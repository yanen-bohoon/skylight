#!/usr/bin/env node
/**
 * repository-governance 可执行检查（PR base..head 差异）。
 *
 * 默认拦截：智能体指令、技能、规则文件、规范/说明散文、交付报告、一次性调试/日志产物。
 * 允许：可执行代码、类型、Schema、测试、CI 配置、许可证，以及内容感知判定为真实产品文档的变更。
 * 例外清单必须存在于基线分支且本 PR 未修改；绑定内容 SHA-256、外部预登记标识与盲评结论。
 * 语义疑点交由现有 Dot 评审，不调用模型、不跑消融。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const EXCEPTION_MANIFEST_PATH = 'scripts/ci/governance-exceptions.json';
export const MAX_EXCEPTION_BYTES = 4096;

export const AUTHORIZED_PRODUCT_DOC_PATHS = Object.freeze([
  'docs/MCP-TOOLS.md',
  'docs/DETAIL.md',
  'README.md',
  'docs/README.md',
]);

export const PROTECTED_GOVERNANCE_PATHS = Object.freeze([
  'scripts/ci/repository-governance.mjs',
  'scripts/ci/check-governance.mjs',
  'test/repository-governance.test.mjs',
  'scripts/ci/check-test-integrity.mjs',
  'test/test-integrity.test.mjs',
  'scripts/ci/requirements-map.mjs',
  'scripts/ci/check-requirements.mjs',
  'test/requirements-traceability.test.mjs',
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

const REQUIRED_GOVERNANCE_JOB = 'repository-governance';
const REQUIRED_GOVERNANCE_COMMANDS = Object.freeze([
  'scripts/ci/check-governance.mjs',
  'scripts/ci/check-test-integrity.mjs',
  'scripts/security/scan-secrets.mjs',
]);
const REQUIRED_GOVERNANCE_TESTS = Object.freeze([
  'test/repository-governance.test.mjs',
  'test/test-integrity.test.mjs',
  'test/secret-scan.test.mjs',
  'test/failure-classification.test.mjs',
  'test/requirements-traceability.test.mjs',
]);
const ZERO_PUSH_SHA = '0'.repeat(40);
export const WORKFLOW_BASE_EXPR = `\${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || (github.event.before != '${ZERO_PUSH_SHA}' && github.event.before || format('{0}^', github.sha)) }}`;
export const WORKFLOW_HEAD_EXPR = `\${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha }}`;

function indentWidth(line) {
  return /^( *)/.exec(line)[1].length;
}

function isYamlIgnorable(line) {
  return /^\s*(?:#.*)?$/.test(line);
}

function unquoteYaml(raw) {
  const value = String(raw ?? '').trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function isYamlFalsy(value) {
  return /^(?:false|0|no|off)$/i.test(String(value ?? '').trim());
}

function parsePermissionsBlock(inline, blockLines) {
  const permissions = {};
  const value = String(inline ?? '').trim();
  if (value !== '') {
    if (/^read-all$/i.test(value)) permissions.all = 'read-all';
    else if (/^write-all$/i.test(value)) permissions.all = 'write-all';
    else {
      const match = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(value);
      if (match !== null) permissions[match[1]] = unquoteYaml(match[2]);
      else permissions.all = unquoteYaml(value);
    }
    return permissions;
  }
  for (const line of blockLines) {
    if (isYamlIgnorable(line)) continue;
    const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (match !== null) permissions[match[1]] = unquoteYaml(match[2]);
  }
  return permissions;
}

function dedentLines(lines) {
  const nonIgnorable = lines.filter((line) => !isYamlIgnorable(line));
  if (nonIgnorable.length === 0) return '';
  const minimum = Math.min(...nonIgnorable.map(indentWidth));
  return lines
    .filter((line) => !isYamlIgnorable(line))
    .map((line) => line.slice(minimum))
    .join('\n');
}

function parseWorkflowSteps(lines) {
  const steps = [];
  let index = 0;
  while (index < lines.length) {
    if (isYamlIgnorable(lines[index])) { index += 1; continue; }
    const start = /^(\s*)-(?:\s+(.*))?$/.exec(lines[index]);
    if (start === null) { index += 1; continue; }
    const stepIndent = start[1].length;
    const itemLines = [];
    if (typeof start[2] === 'string' && start[2].trim() !== '') {
      itemLines.push(`${' '.repeat(stepIndent + 2)}${start[2]}`);
    }
    index += 1;
    while (index < lines.length) {
      if (isYamlIgnorable(lines[index])) { itemLines.push(lines[index]); index += 1; continue; }
      if (indentWidth(lines[index]) <= stepIndent) break;
      itemLines.push(lines[index]);
      index += 1;
    }
    const meaningful = itemLines.filter((line) => !isYamlIgnorable(line));
    if (meaningful.length === 0) { steps.push({ keys: {}, run: '' }); continue; }
    const keyIndent = Math.min(...meaningful.map(indentWidth));
    const step = { keys: {}, run: '' };
    for (let cursor = 0; cursor < itemLines.length;) {
      const line = itemLines[cursor];
      if (isYamlIgnorable(line)) { cursor += 1; continue; }
      if (indentWidth(line) !== keyIndent) { cursor += 1; continue; }
      const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (match === null) { cursor += 1; continue; }
      const key = match[1];
      const rest = match[2].trim();
      if (key === 'run') {
        cursor += 1;
        if (/^[|>][+-]?$/.test(rest) || rest === '') {
          const block = [];
          while (cursor < itemLines.length) {
            if (isYamlIgnorable(itemLines[cursor])) { block.push(itemLines[cursor]); cursor += 1; continue; }
            if (indentWidth(itemLines[cursor]) <= keyIndent) break;
            block.push(itemLines[cursor]);
            cursor += 1;
          }
          step.run = dedentLines(block);
        } else {
          step.run = unquoteYaml(rest);
        }
      } else {
        step.keys[key] = unquoteYaml(rest);
        cursor += 1;
        while (cursor < itemLines.length && (isYamlIgnorable(itemLines[cursor]) || indentWidth(itemLines[cursor]) > keyIndent)) {
          cursor += 1;
        }
      }
    }
    steps.push(step);
  }
  return steps;
}

function parseWorkflowJob(name, jobIndent, jobLines) {
  const job = { name, keys: {}, permissions: {}, steps: [] };
  const body = jobLines.slice(1);
  const meaningful = body.filter((line) => !isYamlIgnorable(line));
  if (meaningful.length === 0) return job;
  const keyIndent = Math.min(...meaningful.map(indentWidth));
  for (let cursor = 0; cursor < body.length;) {
    const line = body[cursor];
    if (isYamlIgnorable(line)) { cursor += 1; continue; }
    if (indentWidth(line) !== keyIndent) { cursor += 1; continue; }
    const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) { cursor += 1; continue; }
    const key = match[1];
    const rest = match[2].trim();
    if (key === 'steps' || key === 'permissions') {
      const block = [];
      cursor += 1;
      while (cursor < body.length) {
        if (isYamlIgnorable(body[cursor])) { block.push(body[cursor]); cursor += 1; continue; }
        if (indentWidth(body[cursor]) <= keyIndent) break;
        block.push(body[cursor]);
        cursor += 1;
      }
      if (key === 'steps') job.steps = parseWorkflowSteps(block);
      else job.permissions = parsePermissionsBlock(rest, block);
    } else if (rest === '' || /^[|>][+-]?$/.test(rest)) {
      const block = [];
      cursor += 1;
      while (cursor < body.length) {
        if (isYamlIgnorable(body[cursor])) { block.push(body[cursor]); cursor += 1; continue; }
        if (indentWidth(body[cursor]) <= keyIndent) break;
        block.push(body[cursor]);
        cursor += 1;
      }
      job.keys[key] = block.map((item) => item.trim()).filter(Boolean).join(' ');
    } else {
      job.keys[key] = unquoteYaml(rest);
      cursor += 1;
    }
  }
  return job;
}

export function parseWorkflowModel(source) {
  const lines = String(source ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const model = { permissions: {}, jobs: new Map() };
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (isYamlIgnorable(line)) { index += 1; continue; }
    if (indentWidth(line) !== 0) { index += 1; continue; }
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) { index += 1; continue; }
    if (match[1] === 'permissions') {
      const rest = match[2].trim();
      index += 1;
      const block = [];
      while (index < lines.length) {
        if (isYamlIgnorable(lines[index])) { block.push(lines[index]); index += 1; continue; }
        if (indentWidth(lines[index]) === 0) break;
        block.push(lines[index]);
        index += 1;
      }
      model.permissions = parsePermissionsBlock(rest, block);
      continue;
    }
    if (match[1] === 'jobs' && match[2].trim() === '') {
      index += 1;
      while (index < lines.length) {
        if (isYamlIgnorable(lines[index])) { index += 1; continue; }
        if (indentWidth(lines[index]) === 0) break;
        const header = /^(\s+)([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/.exec(lines[index]);
        if (header === null) { index += 1; continue; }
        const jobIndent = header[1].length;
        const name = header[2];
        const jobLines = [lines[index]];
        index += 1;
        while (index < lines.length) {
          if (isYamlIgnorable(lines[index])) { jobLines.push(lines[index]); index += 1; continue; }
          if (indentWidth(lines[index]) <= jobIndent) break;
          jobLines.push(lines[index]);
          index += 1;
        }
        model.jobs.set(name, parseWorkflowJob(name, jobIndent, jobLines));
      }
      continue;
    }
    index += 1;
  }
  return model;
}

function collapseWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizedRunLines(run) {
  const physical = String(run ?? '').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return physical.join('\n').replace(/\\\n\s*/g, ' ').split(/\n/).map(collapseWhitespace).filter(Boolean);
}

function isTrustedShellStep(step) {
  if (step.keys.shell !== 'bash') return false;
  return Object.keys(step.keys).every((key) => key === 'name' || key === 'shell');
}

function trustedCommandTemplate(script) {
  return [
    'set -euo pipefail',
    `test -s ${script}`,
    collapseWhitespace(`node ${script} --base "${WORKFLOW_BASE_EXPR}" --head "${WORKFLOW_HEAD_EXPR}"`),
  ];
}

function whitespaceDiffTemplate() {
  return [
    'set -euo pipefail',
    collapseWhitespace(`git diff --check "${WORKFLOW_BASE_EXPR}" "${WORKFLOW_HEAD_EXPR}" -- . ':(exclude)deliverables'`),
  ];
}

function matchesTestTemplate(step, lines) {
  if (!isTrustedShellStep(step)) return false;
  if (lines.length !== 2 || lines[0] !== 'set -euo pipefail') return false;
  const match = /^node --test --test-isolation=none (.+)$/.exec(lines[1]);
  if (match === null) return false;
  const files = match[1].trim().split(/\s+/).sort();
  const expected = [...REQUIRED_GOVERNANCE_TESTS].sort();
  return files.length === expected.length && files.every((file, index) => file === expected[index]);
}

function hasWritePermission(permissions) {
  if (permissions.all === 'write-all') return true;
  return Object.values(permissions).some((value) => /write/i.test(String(value)));
}

function hasContentsRead(permissions) {
  if (permissions.all === 'read-all') return true;
  return String(permissions.contents ?? '').toLowerCase() === 'read';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function governanceWorkflowProblems(source) {
  const problems = [];
  const add = (detail) => problems.push(detail);
  const model = parseWorkflowModel(source);
  const job = model.jobs.get(REQUIRED_GOVERNANCE_JOB);
  if (job === undefined) {
    add(`缺少必跑 job ${REQUIRED_GOVERNANCE_JOB}`);
    return problems;
  }
  if (job.keys.if !== undefined) add(`${REQUIRED_GOVERNANCE_JOB} job 不得用 if 条件禁用或跳过`);
  if (job.keys['continue-on-error'] !== undefined && !isYamlFalsy(job.keys['continue-on-error'])) {
    add(`${REQUIRED_GOVERNANCE_JOB} job 不得设置 continue-on-error`);
  }
  if (typeof job.keys['runs-on'] !== 'string' || job.keys['runs-on'].trim() === '') {
    add(`${REQUIRED_GOVERNANCE_JOB} job 缺少 runs-on`);
  }
  const effectivePermissions = Object.keys(job.permissions).length > 0 ? job.permissions : model.permissions;
  if (!hasContentsRead(effectivePermissions)) {
    add(`${REQUIRED_GOVERNANCE_JOB} 必须只读且声明 contents: read`);
  }
  if (hasWritePermission(model.permissions) || hasWritePermission(job.permissions)) {
    add(`${REQUIRED_GOVERNANCE_JOB} 的 permissions 不得含 write`);
  }

  const stepRuns = [];
  for (const step of job.steps) {
    if (step.keys.if !== undefined) add(`${REQUIRED_GOVERNANCE_JOB} 的 step 不得使用 if 条件跳过`);
    if (step.keys['continue-on-error'] !== undefined && !isYamlFalsy(step.keys['continue-on-error'])) {
      add(`${REQUIRED_GOVERNANCE_JOB} 的 step 不得设置 continue-on-error`);
    }
    const lines = normalizedRunLines(step.run);
    if (lines.length > 0) stepRuns.push({ step, lines });
  }

  const commandPrefixes = ['node ', 'echo ', 'printf ', 'test -s ', 'bash ', 'sh ', 'true', 'false', ': ', 'if ', 'exit '];
  for (const script of REQUIRED_GOVERNANCE_COMMANDS) {
    const template = trustedCommandTemplate(script);
    const referencing = stepRuns.filter(({ lines }) => lines.some((line) => line.includes(script)
      && commandPrefixes.some((prefix) => line.startsWith(prefix))));
    if (referencing.length === 0) {
      add(`缺少实际执行 node ${script} 的必跑命令（注释/echo/改名不算）`);
      continue;
    }
    const trusted = referencing.filter(({ step, lines }) => isTrustedShellStep(step)
      && lines.length === template.length
      && lines.every((line, index) => line === template[index]));
    if (referencing.length !== 1 || trusted.length !== 1) {
      add(`${script} 所在 step 必须严格匹配受信执行模板（仅 set -euo pipefail、test -s 与绑定真实 base/head 的 node 命令；禁止提前 exit、额外命令、set +e 或失效参数）`);
    }
  }

  const testSteps = stepRuns.filter(({ lines }) => lines.some((line) => line.startsWith('node --test')));
  if (!testSteps.some(({ step, lines }) => matchesTestTemplate(step, lines))) {
    add(`repository-governance 必跑测试步骤必须严格为 set -euo pipefail + node --test --test-isolation=none ${REQUIRED_GOVERNANCE_TESTS.join(' ')}（不得增删/重复/跳过）`);
  }

  const allStepRuns = [];
  for (const candidate of model.jobs.values()) {
    for (const step of candidate.steps) {
      const lines = normalizedRunLines(step.run);
      if (lines.length > 0) allStepRuns.push({ step, lines });
    }
  }
  const whitespaceSteps = allStepRuns.filter(({ lines }) => lines.some((line) => line.startsWith('git diff --check ')));
  const whitespaceTemplate = whitespaceDiffTemplate();
  if (whitespaceSteps.length !== 1
    || !isTrustedShellStep(whitespaceSteps[0].step)
    || whitespaceSteps[0].lines.length !== whitespaceTemplate.length
    || !whitespaceSteps[0].lines.every((line, index) => line === whitespaceTemplate[index])) {
    add('必须且只能有一个使用事件可用 base/head 的 git diff --check 空白检查步骤');
  }
  return problems;
}

export function workflowWiringViolations(source) {
  const problems = governanceWorkflowProblems(source);
  return problems.map((detail) => ({
    rule: 'governance-ci-wiring',
    path: '.github/workflows/pr-ci.yml',
    detail,
    exceptionEligible: false,
  }));
}

const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.rs', '.py', '.rb', '.php',
  '.go', '.java', '.kt', '.kts', '.swift', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.lua',
  '.sh', '.bash', '.zsh', '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.sql', '.proto', '.graphql',
  '.gql', '.css', '.scss', '.less', '.html', '.htm', '.vue', '.svelte', '.json', '.jsonc',
  '.json5', '.toml', '.xml', '.yml', '.yaml', '.ini', '.cfg', '.conf', '.lock',
]);
const CONFIG_BASENAMES = new Set([
  '.gitattributes', '.gitignore', '.gitmodules', '.editorconfig', '.npmrc', '.nvmrc',
  '.prettierrc', '.eslintrc', '.dockerignore', 'Dockerfile', 'Makefile', 'CMakeLists.txt',
]);
const PROSE_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.rst', '.adoc', '.asciidoc', '.txt', '.text', '.pdf']);
const LICENSE_RE = /^(?:LICENSE|LICENCE|COPYING|NOTICE)(?:[.-].*)?$/i;
const sha256 = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const normalize = (value) => String(value ?? '').split('\\').join('/');

function extensionOf(file) {
  const base = path.posix.basename(normalize(file));
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot).toLowerCase();
}

function baseOf(file) {
  return path.posix.basename(normalize(file));
}

function isLicensePath(file) {
  return LICENSE_RE.test(baseOf(file));
}

function isConfigPath(file) {
  const normalized = normalize(file);
  const base = baseOf(file);
  if (CONFIG_BASENAMES.has(base)) return true;
  if (normalized === '.github/dependabot.yml' || normalized === '.github/dependabot.yaml') return true;
  if (normalized.startsWith('.github/workflows/') || normalized.startsWith('.github/actions/')) return true;
  if (normalized.startsWith('.githooks/')) return true;
  return false;
}

function isCodePath(file) {
  return CODE_EXTENSIONS.has(extensionOf(file)) || isConfigPath(file);
}

function isTestPath(file) {
  const normalized = normalize(file);
  return normalized.startsWith('test/') || normalized.startsWith('tests/') || /\.test\.[cm]?js$/.test(normalized);
}

function isBinaryText(text) {
  return typeof text === 'string' && text.includes('\0');
}

export function looksLikeProse(text) {
  if (typeof text !== 'string' || text.trim() === '') return false;
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return false;
  const markdownLines = lines.filter((line) => /^\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|\|)/.test(line)).length;
  const codeLines = lines.filter((line) => /^\s*(?:import|export|function|class|const|let|var|def|fn|pub|use|return|if|for|while|switch|case|try|catch|async|await)\b|[{};]\s*$/.test(line)).length;
  return markdownLines / lines.length >= 0.35 && codeLines / lines.length < 0.35;
}

function isProseCandidate(file, text) {
  if (isBinaryText(text)) return false;
  const ext = extensionOf(file);
  if (PROSE_EXTENSIONS.has(ext)) return true;
  if (isLicensePath(file) || isConfigPath(file)) return false;
  if (ext !== '' && CODE_EXTENSIONS.has(ext)) return looksLikeProse(text);
  return true;
}

/* ── 路径分类 ─────────────────────────────────────────────────────────────── */

const AGENT_PATH_PATTERNS = [
  /(^|\/)(?:AGENTS|CLAUDE|CLAUDE\.local|GEMINI|COPILOT|CURSOR)\.md$/i,
  /(^|\/)\.cursorrules$/i,
  /(^|\/)\.(?:windsurfrules|clinerules|aiderrules|cursorrules)$/i,
  /(^|\/)\.cursor\//i,
  /(^|\/)\.claude\//i,
  /(^|\/)\.codex\//i,
  /(^|\/)\.gemini\//i,
  /(^|\/)\.aider\.conf\.ya?ml$/i,
  /(^|\/)\.aiderignore$/i,
  /(^|\/)\.github\/copilot-instructions\.md$/i,
  /(^|\/)copilot-instructions\.md$/i,
  /(^|\/)\.github\/instructions\//i,
  /(^|\/)\.github\/prompts\//i,
  /(^|\/)(?:agent|agents)[-_]?instructions?(?:\.md)?$/i,
];

const SKILL_PATH_PATTERNS = [
  /(^|\/)skills\//i,
  /(^|\/)\.claude\/skills\//i,
  /(^|\/)\.agents\/skills\//i,
  /(^|\/)SKILL\.md$/i,
];

const RULE_PATH_PATTERNS = [
  /(^|\/)\.cursor\/rules\//i,
  /(^|\/)\.claude\/rules\//i,
  /(^|\/)\.agents\/rules\//i,
  /(^|\/)\.windsurf\/rules\//i,
  /(^|\/)\.github\/instructions\//i,
  /(^|\/)rules?\/[^/]+\.(?:md|txt|rules)$/i,
  /(^|\/)(?:RULES|\.rules)$/i,
  /\.rules$/i,
];

const DEBUG_PATH_PATTERNS = [
  /(^|\/)(?:logs?|tmp|temp|\.tmp|\.cache|recordings?|traces?)(\/|$)/i,
  /(^|\/)deliverables\/evidence(\/|$)/i,
  /(^|\/)deliverables\/[^/]*\.md$/i,
  /(^|\/)(?:stdout|stderr|console|output|out|debug)[^/]*\.(?:log|txt|out)$/i,
  /\.(?:log|ndjson|jsonl|out|trace|dump|bak|mutbak|orig|rej|pid|sock|dmp|core|stackdump|tsbuildinfo|lcov|coverage)$/i,
];

function matchesAny(patterns, file) {
  const normalized = normalize(file);
  return patterns.some((pattern) => pattern.test(normalized));
}

/* ── 内容判定 ─────────────────────────────────────────────────────────────── */

export function hasAgentInstructionContent(text) {
  const value = String(text ?? '');
  const signals = [
    /^#{1,6}\s*(?:AGENTS|CLAUDE|CURSOR|COPILOT|WINDSURF|AI\s+AGENT|AGENT\s+INSTRUCTIONS?|智能体指令|代理指令)\b/im,
    /<!--\s*(?:AGENTS|CLAUDE|CURSOR|COPILOT)\b/i,
    /^\s*---\s*$[\s\S]{0,800}?\b(?:globs|alwaysApply|applyTo)\s*:/m,
    /\byou are (?:an? )?(?:ai|assistant|agent|coding agent|pair programmer)\b/i,
    /\b(?:follow|obey) these (?:rules|instructions)\b/i,
    /\bwhen (?:the )?user (?:asks|requests)\b/i,
    /你是(?:一个)?(?:AI|智能体|助手)/,
    /(?:必须|务必|严格)遵守以下(?:规则|指令)/,
    /\b(?:AGENTS|CLAUDE)\.md\b/,
    /\bcopilot-instructions\.md\b/i,
    /\.cursorrules\b/i,
  ];
  return signals.some((pattern) => pattern.test(value));
}

export function hasSkillContent(text) {
  const value = String(text ?? '');
  const frontmatter = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n/.exec(value);
  if (frontmatter !== null) {
    const body = frontmatter[1];
    if (/\bname\s*:/i.test(body) && /\bdescription\s*:/i.test(body)
      && /(?:allowed-tools|user-invocable|disable-model-invocation)\s*:/i.test(body)) return true;
  }
  if (/^#{1,6}\s*(?:\S+\s+)?skill\b/im.test(value) && /^#{1,6}\s*(?:instructions|workflow|usage)\b/im.test(value)) return true;
  return false;
}

export function hasRuleFileContent(text) {
  const value = String(text ?? '');
  if (/^\s*---\s*$[\s\S]{0,800}?\b(?:globs|alwaysApply|applyTo)\s*:/m.test(value)) return true;
  if (/^#{1,6}\s*(?:Rules|Project Rules|Coding Rules|Agent Rules|规则)\b/im.test(value)) {
    const directives = value.split(/\r?\n/).filter((line) => /^\s*[-*+]\s*(?:MUST|NEVER|ALWAYS|必须|禁止|不要)\b/i.test(line)).length;
    if (directives >= 2) return true;
  }
  return false;
}

export function hasReportContent(text) {
  const value = String(text ?? '');
  const heading = /^#{1,6}\s*.*(?:评审报告|自测记录|实施报告|交付报告|返工报告|验证报告|审计报告|交付验收|四段回报|Review Report|Delivery Report|Test Report|Implementation Report|Assessment Report)/im;
  if (heading.test(value)) return true;
  const markers = [
    /未验边界/, /未验证边界/, /改动清单/, /验证结果/, /测试结果/, /证据清单/, /范围与边界/,
    /四段回报/, /评审结论/, /风险与缺口/, /结论：/, /通过\s+\d+\s*\/\s*\d+/, /skipped\s+\d+/,
  ];
  return markers.filter((pattern) => pattern.test(value)).length >= 2;
}

export function hasSpecContent(text) {
  const value = String(text ?? '');
  return /^#{1,6}\s*.*(?:规范|规格|设计方案|设计报告|技术方案|实施规格|需求文档|契约|PRD|RFC|Specification|Design Doc|Requirements?)\b/im.test(value)
    || /^(?:规范|规格|设计报告|技术方案|PRD|RFC)\s*[:：]/m.test(value);
}

export function looksLikeProductDoc(file, text) {
  const normalized = normalize(file);
  if (AUTHORIZED_PRODUCT_DOC_PATHS.includes(normalized)) return true;
  if (!(normalized.startsWith('docs/') || baseOf(normalized) === 'README.md')) return false;
  const value = String(text ?? '');
  if (hasReportContent(value) || hasSpecContent(value)) return false;
  const hasHeading = /^#{1,6}\s+\S/m.test(value);
  const hasCodeOrTable = /```/.test(value) || /`[^`]+`/.test(value) || /^\|.*\|/m.test(value);
  return hasHeading && hasCodeOrTable && value.trim().length >= 40;
}

/* ── 规则表 ───────────────────────────────────────────────────────────────── */

function contentOf(change) {
  if (change.headContent === null) return '';
  if (change.status === 'M') return change.addedLines.join('\n');
  return change.headContent;
}

export const GOVERNANCE_RULES = Object.freeze([
  {
    id: 'agent-instructions',
    exceptionEligible: true,
    check(change) {
      if (change.status === 'D') return [];
      const found = [];
      if (matchesAny(AGENT_PATH_PATTERNS, change.path) || (change.oldPath && matchesAny(AGENT_PATH_PATTERNS, change.oldPath))) {
        found.push({ rule: 'agent-instructions', path: change.path, detail: change.oldPath ? `rename from ${change.oldPath}` : '智能体指令文件' });
      } else if (isProseCandidate(change.path, change.headContent ?? '') && hasAgentInstructionContent(contentOf(change))) {
        found.push({ rule: 'agent-instructions', path: change.path, detail: '内容为智能体指令' });
      }
      return found;
    },
  },
  {
    id: 'skills',
    exceptionEligible: true,
    check(change) {
      if (change.status === 'D') return [];
      const found = [];
      if (matchesAny(SKILL_PATH_PATTERNS, change.path) || (change.oldPath && matchesAny(SKILL_PATH_PATTERNS, change.oldPath))) {
        found.push({ rule: 'skills', path: change.path, detail: change.oldPath ? `rename from ${change.oldPath}` : '技能目录/文件' });
      } else if (isProseCandidate(change.path, change.headContent ?? '') && hasSkillContent(contentOf(change))) {
        found.push({ rule: 'skills', path: change.path, detail: '内容为技能定义' });
      }
      return found;
    },
  },
  {
    id: 'rule-files',
    exceptionEligible: true,
    check(change) {
      if (change.status === 'D') return [];
      const found = [];
      if (matchesAny(RULE_PATH_PATTERNS, change.path) || (change.oldPath && matchesAny(RULE_PATH_PATTERNS, change.oldPath))) {
        found.push({ rule: 'rule-files', path: change.path, detail: change.oldPath ? `rename from ${change.oldPath}` : '规则文件' });
      } else if (isProseCandidate(change.path, change.headContent ?? '') && hasRuleFileContent(contentOf(change))) {
        found.push({ rule: 'rule-files', path: change.path, detail: '内容为规则文件' });
      }
      return found;
    },
  },
  {
    id: 'debug-log-artifacts',
    exceptionEligible: false,
    check(change) {
      if (change.status === 'D') return [];
      if (matchesAny(DEBUG_PATH_PATTERNS, change.path) || (change.oldPath && matchesAny(DEBUG_PATH_PATTERNS, change.oldPath))) {
        return [{ rule: 'debug-log-artifacts', path: change.path, detail: change.oldPath ? `rename from ${change.oldPath}` : '一次性调试/日志/证据产物' }];
      }
      return [];
    },
  },
  {
    id: 'delivery-report',
    exceptionEligible: true,
    check(change) {
      if (change.status === 'D') return [];
      const found = [];
      const normalized = normalize(change.path);
      const oldNormalized = normalize(change.oldPath ?? '');
      const prose = isProseCandidate(change.path, change.headContent ?? '');
      if (normalized.startsWith('deliverables/') && !isCodePath(normalized) && !isLicensePath(normalized)) {
        found.push({ rule: 'delivery-report', path: change.path, detail: '交付报告/证据类文本默认拦截' });
      } else if (oldNormalized.startsWith('deliverables/') && !isCodePath(normalized) && !isLicensePath(normalized)) {
        found.push({ rule: 'delivery-report', path: change.path, detail: `rename from ${change.oldPath}` });
      } else if (prose && hasReportContent(contentOf(change))) {
        found.push({ rule: 'delivery-report', path: change.path, detail: '内容为交付报告/评审/自测记录' });
      }
      return found;
    },
  },
  {
    id: 'spec-prose',
    exceptionEligible: true,
    check(change) {
      if (change.status === 'D') return [];
      const found = [];
      const normalized = normalize(change.path);
      const oldNormalized = normalize(change.oldPath ?? '');
      const prose = isProseCandidate(change.path, change.headContent ?? '');
      if (normalized.startsWith('specs/') && prose) {
        found.push({ rule: 'spec-prose', path: change.path, detail: '规范/规格文本默认拦截' });
      } else if (oldNormalized.startsWith('specs/') && prose) {
        found.push({ rule: 'spec-prose', path: change.path, detail: `rename from ${change.oldPath}` });
      } else if (prose) {
        const content = contentOf(change);
        if (hasSpecContent(content)) {
          found.push({ rule: 'spec-prose', path: change.path, detail: '内容为规范/设计说明散文' });
        } else if (change.status !== 'M') {
          const authorized = AUTHORIZED_PRODUCT_DOC_PATHS.includes(normalized) || looksLikeProductDoc(change.path, change.headContent ?? '');
          if (!authorized) {
            found.push({ rule: 'spec-prose', path: change.path, detail: '未授权的说明/规范散文默认拦截' });
          }
        }
      }
      return found;
    },
  },
  {
    id: 'governance-ci-wiring',
    exceptionEligible: false,
    check(change) {
      if (change.status === 'D') return [];
      if (normalize(change.path) !== '.github/workflows/pr-ci.yml') return [];
      return workflowWiringViolations(change.headContent ?? '');
    },
  },
]);

/** 对单个变更运行规则（可传入规则子集用于变异红证）。 */
export function classifyChange(change, { rules = GOVERNANCE_RULES } = {}) {
  const all = [];
  for (const rule of rules) {
    for (const violation of rule.check(change)) {
      all.push({ ...violation, rule: violation.rule ?? rule.id, exceptionEligible: rule.exceptionEligible });
    }
  }
  const seen = new Set();
  return all.filter((violation) => {
    const key = `${violation.rule}\0${violation.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* ── 例外清单与 git 差异 ─────────────────────────────────────────────────── */

function git(repoRoot, args, options = {}) {
  const run = spawnSync('git', ['-C', repoRoot, '-c', 'core.quotePath=false', ...args], {
    encoding: options.encoding ?? 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error !== undefined && run.error !== null) throw run.error;
  if (run.status !== 0) throw new Error(`git ${args[0]} 失败 (${run.status}): ${String(run.stderr ?? '').trim().slice(0, 300)}`);
  return run.stdout;
}

function showAt(repoRoot, rev, file) {
  try {
    return git(repoRoot, ['show', `${rev}:${file}`]);
  } catch {
    return null;
  }
}

function parseNameStatus(output) {
  const tokens = output.split('\0').filter((token, index, all) => !(token === '' && index === all.length - 1));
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
      const file = tokens[index++];
      changes.push({ status: code, oldPath: null, path: file });
    }
  }
  return changes;
}

function parseAddedLines(diffText) {
  const lines = [];
  for (const line of String(diffText ?? '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) lines.push(line.slice(1));
  }
  return lines;
}

function validateExceptionEntry(entry, headContent) {
  if (entry === null || typeof entry !== 'object') return { rule: 'exception-missing-evidence', detail: '例外条目非法' };
  if (typeof entry.path !== 'string' || entry.path === '' || path.isAbsolute(entry.path) || normalize(entry.path).split('/').includes('..')) {
    return { rule: 'exception-missing-evidence', detail: '例外 path 非法' };
  }
  if (typeof entry.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.contentSha256)) {
    return { rule: 'exception-missing-evidence', detail: '缺少内容 SHA-256' };
  }
  if (typeof entry.externalRegistrationId !== 'string' || entry.externalRegistrationId.trim().length < 4) {
    return { rule: 'exception-missing-evidence', detail: '缺少外部预登记标识' };
  }
  const review = entry.blindReview;
  if (review === null || typeof review !== 'object'
    || typeof review.reviewId !== 'string' || review.reviewId.trim().length < 3
    || !['approved', '通过', 'pass'].includes(String(review.conclusion ?? '').toLowerCase())) {
    return { rule: 'exception-missing-evidence', detail: '缺少盲评标识或通过结论' };
  }
  if (typeof entry.reason !== 'string' || entry.reason.trim().length < 4) {
    return { rule: 'exception-missing-evidence', detail: '缺少不可自动化理由' };
  }
  if (headContent === null || headContent === undefined) {
    return { rule: 'exception-hash-mismatch', detail: '例外文件在 head 不存在' };
  }
  if (isBinaryText(headContent) || Buffer.byteLength(headContent, 'utf8') > MAX_EXCEPTION_BYTES) {
    return { rule: 'exception-not-minimal', detail: `例外仅允许 <=${MAX_EXCEPTION_BYTES} 字节的极简文本` };
  }
  if (sha256(headContent) !== entry.contentSha256) {
    return { rule: 'exception-hash-mismatch', detail: '内容 SHA-256 与预登记例外不符' };
  }
  return null;
}

export function resolveMergeBase(repoRoot, base, head) {
  const resolved = String(git(repoRoot, ['merge-base', base, head])).trim();
  if (resolved === '') throw new Error(`git merge-base 失败：${base} 与 ${head} 没有共同祖先`);
  return resolved;
}

function protectedGuardSelfChange(change, compareBaseContent) {
  const normalized = normalize(change.path);
  if (!PROTECTED_GOVERNANCE_PATHS.includes(normalized)) return null;
  if (normalized === '.github/workflows/pr-ci.yml') return null;
  if (change.status === 'A' || change.status === 'D' || compareBaseContent === null) return null;
  return {
    rule: 'protected-guard-change',
    path: change.path,
    detail: '受保护治理守卫被修改，须基线预登记的外部预批准例外',
    exceptionEligible: true,
  };
}

export function checkGovernance({
  repoRoot = ROOT,
  base,
  head,
  rules = GOVERNANCE_RULES,
  exceptionManifestPath = EXCEPTION_MANIFEST_PATH,
} = {}) {
  if (!base || !head) throw new Error('必须提供 base 与 head 提交');
  const violations = [];
  const compareBase = resolveMergeBase(repoRoot, base, head);
  const baseManifest = showAt(repoRoot, compareBase, exceptionManifestPath);
  const headManifest = showAt(repoRoot, head, exceptionManifestPath);
  const manifestTampered = baseManifest !== headManifest;
  let exceptions = new Map();
  if (manifestTampered) {
    violations.push({
      rule: 'exception-manifest-tamper',
      path: exceptionManifestPath,
      detail: baseManifest === null ? 'PR 新增例外清单自证放行被拒' : 'PR 修改/删除例外清单被拒',
      exceptionEligible: false,
    });
  } else if (baseManifest !== null) {
    try {
      const parsed = JSON.parse(baseManifest);
      if (parsed === null || typeof parsed !== 'object' || parsed.schema !== 1 || !Array.isArray(parsed.exceptions)) {
        violations.push({ rule: 'exception-manifest-invalid', path: exceptionManifestPath, detail: '例外清单结构非法', exceptionEligible: false });
      } else {
        for (const entry of parsed.exceptions) {
          if (entry !== null && typeof entry === 'object' && typeof entry.path === 'string') {
            exceptions.set(normalize(entry.path), entry);
          }
        }
      }
    } catch {
      violations.push({ rule: 'exception-manifest-invalid', path: exceptionManifestPath, detail: '例外清单 JSON 解析失败', exceptionEligible: false });
    }
  }

  const rawStatus = git(repoRoot, ['diff', '--name-status', '-z', '--find-renames', compareBase, head]);
  const changes = parseNameStatus(rawStatus);
  let filesChecked = 0;
  for (const change of changes) {
    filesChecked += 1;
    const baseContent = change.status === 'A' ? null : showAt(repoRoot, compareBase, change.oldPath ?? change.path);
    const headContent = change.status === 'D' ? null : showAt(repoRoot, head, change.path);
    let addedLines = [];
    if (change.status !== 'D') {
      if (change.status === 'A' || change.status === 'R') {
        addedLines = (headContent ?? '').split(/\r?\n/);
      } else {
        addedLines = parseAddedLines(git(repoRoot, ['diff', '--unified=0', '--no-color', '--no-ext-diff', compareBase, head, '--', change.path]));
      }
    }
    const context = {
      status: change.status === 'R' ? 'R' : change.status === 'M' ? 'M' : change.status === 'A' ? 'A' : change.status,
      oldPath: change.oldPath,
      path: change.path,
      baseContent,
      headContent,
      addedLines,
    };
    const found = classifyChange(context, { rules });
    if (normalize(change.path) !== '.github/workflows/pr-ci.yml') {
      const selfChange = protectedGuardSelfChange(change, baseContent);
      if (selfChange !== null) found.push({ ...selfChange, exceptionEligible: true });
    }
    const exception = exceptions.get(normalize(change.path));
    let exceptionProblem = null;
    if (exception !== undefined && !manifestTampered && change.status !== 'D') {
      exceptionProblem = validateExceptionEntry(exception, headContent);
      if (exceptionProblem !== null) {
        violations.push({ ...exceptionProblem, path: change.path, exceptionEligible: false });
      }
    }
    for (const violation of found) {
      if (exception !== undefined && exceptionProblem === null && violation.exceptionEligible) continue;
      violations.push(violation);
    }
  }

  for (const change of changes) {
    const changed = normalize(change.path);
    const old = change.oldPath === null ? null : normalize(change.oldPath);
    if (change.status === 'D' && PROTECTED_GOVERNANCE_PATHS.includes(changed)) {
      violations.push({ rule: 'deleted-guard-file', path: changed, detail: '受保护治理守卫/CI 文件被删除', exceptionEligible: false });
    }
    if ((change.status === 'R' || change.status === 'C') && old !== null && PROTECTED_GOVERNANCE_PATHS.includes(old)) {
      violations.push({ rule: 'moved-guard-file', path: old, detail: `受保护治理守卫/CI 文件被移动/改名到 ${changed}`, exceptionEligible: false });
    }
  }

  const seen = new Set();
  const deduped = violations.filter((violation) => {
    const key = `${violation.rule}\0${violation.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    ok: deduped.length === 0,
    filesChecked,
    violations: deduped,
    semanticReview: 'existing-dot-review',
  };
}
