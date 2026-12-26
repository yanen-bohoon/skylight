#!/usr/bin/env node
/**
 * 测试/CI 失败分类：新增、基线、网络、偶发、需求歧义。
 *
 * 输入为 node --test / npm test 输出（spec 或 TAP 报告器）；输出只含分类、测试名、
 * 文件:行号与规则/基线 id，不回显失败原文，避免日志里的 token/私钥/主机信息外泄。
 *
 * 用法：
 *   node scripts/ci/classify-failures.mjs --log <file> [--rerun] [--json]
 *   node --test --test-isolation=none test/foo.test.mjs 2>&1 | node scripts/ci/classify-failures.mjs
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const KNOWN_BASELINES_PATH = path.join(ROOT, 'scripts/ci/known-baselines.json');
export const CATEGORIES = Object.freeze(['baseline', 'network', 'flaky', 'requirement-ambiguity', 'new']);

const NETWORK_PATTERNS = [
  /\bENOTFOUND\b/i,
  /\bEAI_AGAIN\b/i,
  /\bECONNRESET\b/i,
  /\bETIMEDOUT\b/i,
  /\bEHOSTUNREACH\b/i,
  /\bENETUNREACH\b/i,
  /getaddrinfo/i,
  /fetch failed/i,
  /socket hang up/i,
  /npm ERR!\s+network/i,
  /registry\.npmjs\.org/i,
  /TLS handshake|CERT_[A-Z_]+/i,
  /network timeout/i,
];

const REQUIREMENT_AMBIGUITY_PATTERNS = [
  /requirements?-map/i,
  /缺少核心需求映射/,
  /找不到验收测试/,
  /未执行验收测试/,
  /需求歧义/,
  /ambiguous requirement/i,
  /unmapped requirement/i,
  /acceptance test.*(?:missing|not found)/i,
  /spec(?:ification)? ambiguous/i,
  /contract ambiguous/i,
  /契约歧义|规范歧义/,
];

const SECRET_PATTERNS = [
  new RegExp(['-----BEGIN', '[A-Z0-9 ]*PRIVATE KEY-----'].join(' ')),
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/g,
  /\b(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*['"]?[^\s'"]{6,}/gi,
  /(\bhttps?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
];

export function redactSecrets(text) {
  let value = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) {
    value = value.replace(pattern, (match, prefix) => {
      if (typeof prefix === 'string' && prefix.startsWith('http')) return `${prefix}[REDACTED]@`;
      if (match.startsWith('-----BEGIN')) return '[REDACTED_PRIVATE_KEY]';
      return '[REDACTED]';
    });
  }
  return value;
}

function stripDuration(title) {
  return title.replace(/\s+\([\d.]+m?s\)\s*$/, '').trim();
}

/** 解析 spec 与 TAP 两种报告器里的失败项；同标题合并，摘要区补齐文件与断言消息。 */
export function parseTestFailures(log) {
  const lines = String(log ?? '').split(/\r?\n/);
  const failures = new Map();
  let inFailingSummary = false;
  let pendingFile = null;
  let pendingLine = null;
  const upsert = (title, extra = {}) => {
    const clean = stripDuration(title);
    if (clean === '') return null;
    if (!failures.has(clean)) {
      failures.set(clean, { test: clean, file: null, line: null, message: '', reporter: 'spec' });
    }
    const entry = failures.get(clean);
    if (extra.file !== undefined && extra.file !== null) entry.file = extra.file;
    if (extra.line !== undefined && extra.line !== null) entry.line = extra.line;
    if (extra.message !== undefined && extra.message !== null && extra.message !== '') {
      entry.message = extra.message.slice(0, 8000);
    }
    if (extra.reporter !== undefined) entry.reporter = extra.reporter;
    return entry;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(?:✖\s+)?failing tests:\s*$/.test(line)) {
      inFailingSummary = true;
      pendingFile = null;
      pendingLine = null;
      continue;
    }
    if (inFailingSummary) {
      const at = /^test at\s+([^\s:]+\.[cm]?js):(\d+):\d+/.exec(line);
      if (at !== null) {
        pendingFile = at[1];
        pendingLine = Number(at[2]);
        continue;
      }
      const summaryFail = /^\s*✖\s+(.+?)\s*$/.exec(line);
      if (summaryFail !== null) {
        const messageLines = [];
        for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
          const next = lines[cursor];
          if (/^test at\s+/.test(next) || /^\s*✖\s+/.test(next)) break;
          messageLines.push(next);
        }
        upsert(summaryFail[1], {
          file: pendingFile,
          line: pendingLine,
          message: messageLines.join('\n'),
        });
      }
      continue;
    }

    const progressAt = /^test at\s+([^\s:]+\.[cm]?js):(\d+):\d+/.exec(line);
    if (progressAt !== null) {
      pendingFile = progressAt[1];
      pendingLine = Number(progressAt[2]);
      continue;
    }

    const tapMatch = /^not ok\s+\d+\s+-\s+(.*)$/.exec(line);
    if (tapMatch !== null) {
      const title = tapMatch[1].replace(/\s+#\s+(?:SKIP|TODO)\b.*$/i, '');
      const messageLines = [];
      let cursor = index + 1;
      for (; cursor < lines.length; cursor += 1) {
        const next = lines[cursor];
        if (/^(?:not ok|ok)\s+\d+\s+-/.test(next) || /^\d+\.\.\d+/.test(next) || /^# (?:tests|pass|fail|skipped)/.test(next)) break;
        messageLines.push(next);
      }
      upsert(title, { message: messageLines.join('\n'), reporter: 'tap' });
      continue;
    }

    const specMatch = /^\s*✖\s+(.+?)\s*$/.exec(line);
    if (specMatch !== null && !/^✖\s+failing tests:/.test(line)) {
      const messageLines = [];
      let file = pendingFile;
      let lineNo = pendingLine;
      pendingFile = null;
      pendingLine = null;
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const next = lines[cursor];
        if (/^\s*(?:✔|✖)\s+/.test(next) || /^ℹ\s+/.test(next) || /^\d+\.\.\d+/.test(next) || /^# (?:tests|pass|fail|skipped)/.test(next)) break;
        messageLines.push(next);
        if (file === null) {
          const at = /^test at\s+([^\s:]+\.[cm]?js):(\d+):\d+/.exec(next);
          if (at !== null) {
            file = at[1];
            lineNo = Number(at[2]);
          }
        }
      }
      upsert(specMatch[1], { file, line: lineNo, message: messageLines.join('\n') });
    }
  }
  return [...failures.values()];
}

export function loadKnownBaselines(baselinePath = KNOWN_BASELINES_PATH) {
  if (!existsSync(baselinePath)) return [];
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  return Array.isArray(parsed.baselines) ? parsed.baselines : [];
}

function baselineHit(failure, baselines) {
  const haystack = `${failure.test}\n${failure.message}\n${failure.file ?? ''}`;
  for (const baseline of baselines) {
    if (!Array.isArray(baseline.patterns) || baseline.patterns.length === 0) continue;
    try {
      if (baseline.patterns.every((pattern) => new RegExp(pattern, 'i').test(haystack))) return baseline;
    } catch {
      // 非法基线正则不生效，但不算命中。
    }
  }
  return null;
}

export function classifyFailure(failure, { baselines = [], rerun = null } = {}) {
  const haystack = `${failure.test}\n${failure.message}\n${failure.file ?? ''}`;
  const baseline = baselineHit(failure, baselines);
  if (baseline !== null) {
    return { ...failure, category: 'baseline', baselineId: baseline.id, reason: baseline.reason ?? 'known baseline' };
  }
  if (REQUIREMENT_AMBIGUITY_PATTERNS.some((pattern) => pattern.test(haystack))) {
    return { ...failure, category: 'requirement-ambiguity', reason: 'requirement mapping/acceptance ambiguity' };
  }
  if (NETWORK_PATTERNS.some((pattern) => pattern.test(haystack))) {
    return { ...failure, category: 'network', reason: 'network/dependency transport failure' };
  }
  if (typeof rerun === 'function') {
    const outcome = rerun(failure);
    if (outcome === true) {
      return { ...failure, category: 'flaky', rerunPassed: true, reason: 'passed on rerun' };
    }
    if (outcome === false) {
      return { ...failure, category: 'new', rerunPassed: false, reason: 'reproduced on rerun' };
    }
  }
  return { ...failure, category: 'new', reason: 'new or unclassified failure' };
}

export function classifyFailures(log, { baselines = loadKnownBaselines(), rerun = null } = {}) {
  const parsed = parseTestFailures(log);
  const failures = parsed.map((failure) => classifyFailure(failure, { baselines, rerun }));
  const counts = Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
  for (const failure of failures) counts[failure.category] += 1;
  return {
    counts,
    total: failures.length,
    actionable: counts.new + counts['requirement-ambiguity'],
    failures: failures.map((failure) => ({
      test: redactSecrets(failure.test).slice(0, 240),
      file: failure.file,
      line: failure.line,
      category: failure.category,
      baselineId: failure.baselineId,
      reason: failure.reason,
      rerunPassed: failure.rerunPassed,
    })),
  };
}

function rerunFailure(failure, { root = ROOT, timeoutMs = 180_000 } = {}) {
  if (failure.file === null || failure.test === '') return null;
  const file = path.isAbsolute(failure.file) ? failure.file : path.join(root, failure.file);
  if (!existsSync(file)) return null;
  const escaped = failure.test.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const run = spawnSync(
    process.execPath,
    ['--test', '--test-isolation=none', '--test-name-pattern', `^${escaped}$`, file],
    { cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
  );
  return run.status === 0 && run.error === undefined;
}

function main() {
  const args = process.argv.slice(2);
  let logPath = null;
  let json = false;
  let rerun = false;
  let baselinesPath = KNOWN_BASELINES_PATH;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--log') logPath = args[++index] ?? null;
    else if (arg === '--json') json = true;
    else if (arg === '--rerun') rerun = true;
    else if (arg === '--known-baselines') baselinesPath = path.resolve(args[++index] ?? '');
    else {
      console.error(`classify-failures: 未知参数 ${arg}`);
      process.exit(2);
    }
  }
  let log;
  if (logPath !== null) {
    if (!existsSync(logPath)) {
      console.error(`classify-failures: 日志不存在 ${logPath}`);
      process.exit(2);
    }
    log = readFileSync(logPath, 'utf8');
  } else {
    log = readFileSync(0, 'utf8');
  }
  const baselines = loadKnownBaselines(baselinesPath);
  const rerunFn = rerun ? (failure) => rerunFailure(failure) : null;
  const result = classifyFailures(log, { baselines, rerun: rerunFn });
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`failure-triage: total=${result.total} actionable=${result.actionable} counts=${JSON.stringify(result.counts)}`);
    for (const failure of result.failures) {
      const where = failure.file ? `${failure.file}${failure.line ? `:${failure.line}` : ''}` : 'unknown-file';
      const tag = failure.baselineId ? `baseline:${failure.baselineId}` : failure.category;
      console.log(`- [${tag}] ${failure.test} (${where})`);
    }
  }
  process.exit(result.actionable > 0 ? 1 : 0);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
