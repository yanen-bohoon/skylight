#!/usr/bin/env node
/**
 * 推送前项目敏感信息检查：私钥块、token/凭据、设备序列号/COM/主机名、日志/归档路径泄密。
 *
 * 命中时只输出规则名 + 文件:行号，绝不回显秘密原文；发现命中返回非零。
 *
 * 用法：
 *   node scripts/security/scan-secrets.mjs --staged
 *   node scripts/security/scan-secrets.mjs --range <base>..<head>
 *   node scripts/security/scan-secrets.mjs --base <sha> --head <sha>
 *   node scripts/security/scan-secrets.mjs --files <path...>
 *   node scripts/security/scan-secrets.mjs --pre-push      # 从 stdin 读 pre-push ref 行
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const PLACEHOLDER = /^(?:example|changeme|change-me|placeholder|redacted|dummy|fake|test|none|null|undefined|password|passwd|passphrase|secret|token|true|false|\*+|x+|<[^>]*>|\$\{[^}]*\}|process\.env.*|env\..*|os\.environ.*|\$[A-Z_]+)$/i;

export const RULES = Object.freeze([
  {
    id: 'private-key-block',
    scope: 'all',
    pattern: new RegExp(['-----BEGIN', '[A-Z0-9 ]*PRIVATE KEY-----'].join(' ')),
  },
  {
    id: 'token-pattern',
    scope: 'all',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/,
  },
  {
    id: 'bearer-token',
    scope: 'all',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/,
  },
  {
    id: 'credential-url',
    scope: 'all',
    pattern: /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/i,
  },
  {
    id: 'credential-assignment',
    scope: 'all',
    pattern: /\b(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\s*[:=]\s*(['"]?)([^\s'"`,;]{8,})/gi,
    accept(match) {
      const value = match[2] ?? '';
      return !PLACEHOLDER.test(value) && !/REDACTED|CHANGEME|EXAMPLE/i.test(value);
    },
  },
  {
    id: 'device-serial',
    scope: 'artifact',
    pattern: /\b(?:SN|S\/N|Serial(?:Number|No)?|序列号|设备序列号)\s*[:=#]\s*[A-Za-z0-9][A-Za-z0-9-]{7,}\b/i,
  },
  {
    id: 'com-path',
    scope: 'artifact',
    pattern: /\bCOM(?:[1-9]|[1-9]\d|[1-9]\d\d)\b/,
  },
  {
    id: 'hostname',
    scope: 'artifact',
    pattern: /\b(?:DESKTOP|LAPTOP|WIN)-[A-Z0-9]{6,}\b|\bhost(?:name)?\s*[:=]\s*[A-Za-z0-9][A-Za-z0-9.-]{3,}\b/i,
  },
  {
    id: 'user-path-leak',
    scope: 'artifact',
    pattern: /\b[A-Za-z]:\\Users\\[^\\\s]+\\|(?:^|\s)\/home\/[^/\s]+\//,
  },
]);

function normalize(file) {
  return String(file).split('\\').join('/');
}

export function isArtifactPath(file) {
  const normalized = normalize(file).toLowerCase();
  if (/(^|\/)(?:logs?|archives?|recordings?|traces?|evidence|tmp|temp|out|output)(\/|$)/.test(normalized)) return true;
  if (/(^|\/)\.env(?:\.|$)/.test(normalized)) return true;
  return /\.(?:log|ndjson|jsonl|out|trace|dump|bak|tmp|env|ini|cfg|conf)$/.test(normalized);
}

function ruleApplies(rule, file) {
  return rule.scope === 'all' || isArtifactPath(file);
}

function scanLine(line, file, lineNo, rules) {
  const findings = [];
  for (const rule of rules) {
    if (!ruleApplies(rule, file)) continue;
    const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
    const pattern = new RegExp(rule.pattern.source, flags);
    for (const match of line.matchAll(pattern)) {
      if (typeof rule.accept === 'function' && !rule.accept(match)) continue;
      findings.push({ rule: rule.id, file: normalize(file), line: lineNo });
      break;
    }
  }
  return findings;
}

/** 扫描文本内容（按行）；返回的 finding 只有 rule/file/line，不含命中文本。 */
export function scanText(text, { file = '<text>', rules = RULES } = {}) {
  const findings = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    findings.push(...scanLine(lines[index], file, index + 1, rules));
  }
  return findings;
}

function isBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

export function scanFiles(root, files, { rules = RULES } = {}) {
  const findings = [];
  for (const relative of files) {
    const full = path.isAbsolute(relative) ? relative : path.join(root, relative);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const buffer = readFileSync(full);
    if (isBinary(buffer)) continue;
    const display = path.isAbsolute(relative) ? path.relative(root, full) : relative;
    findings.push(...scanText(buffer.toString('utf8'), { file: display, rules }));
  }
  return findings;
}

function parseAddedLinesFromDiff(diffText, rules) {
  const findings = [];
  const lines = String(diffText ?? '').split(/\r?\n/);
  let currentFile = null;
  let newLine = 0;
  for (const line of lines) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      currentFile = target === '/dev/null' ? null : target.replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('--- ')) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk !== null) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('new file mode')
      || line.startsWith('deleted file mode') || line.startsWith('similarity index') || line.startsWith('rename ')) {
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (currentFile !== null) {
        findings.push(...scanLine(line.slice(1), currentFile, newLine, rules));
      }
      newLine += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      // 删除行不是新增内容。
    } else if (line.startsWith(' ')) {
      newLine += 1;
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
    }
  }
  return findings;
}

function git(repoRoot, args, options = {}) {
  const run = spawnSync('git', ['-C', repoRoot, '-c', 'core.quotePath=false', ...args], {
    encoding: options.encoding ?? 'utf8',
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error !== undefined && run.error !== null) throw run.error;
  if (run.status !== 0) throw new Error(`git ${args[0]} 失败 (${run.status})`);
  return run.stdout;
}

function scanDiff(repoRoot, args, rules) {
  const diff = git(repoRoot, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--find-renames', ...args]);
  return parseAddedLinesFromDiff(diff, rules);
}

function resolveMergeBase(repoRoot, base, head) {
  try {
    const resolved = String(git(repoRoot, ['merge-base', base, head])).trim();
    return resolved === '' ? null : resolved;
  } catch {
    return null;
  }
}

function scanAddedBlobs(repoRoot, base, head, rules) {
  const findings = [];
  if (base === head) return findings;
  const status = git(repoRoot, ['diff', '--name-status', '-z', '--no-renames', base, head]);
  const tokens = String(status).split('\0').filter((token, index, all) => !(token === '' && index === all.length - 1));
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const code = tokens[index][0];
    const file = tokens[index + 1];
    if (code !== 'A') continue;
    let content;
    try {
      content = git(repoRoot, ['show', `${head}:${file}`]);
    } catch {
      continue;
    }
    if (typeof content !== 'string' || content.includes('\0')) continue;
    findings.push(...scanText(content, { file, rules }));
  }
  return findings;
}

export function scanStaged({ repoRoot = ROOT, rules = RULES } = {}) {
  return scanDiff(repoRoot, ['--cached'], rules);
}

export function scanCommit({ repoRoot = ROOT, commit, rules = RULES } = {}) {
  // -m --first-parent 同时覆盖普通提交与合并提交对第一父的差异，
  // 避免合并提交里偷偷带入的敏感内容被默认 diff-tree 漏掉。
  const diff = git(repoRoot, ['diff-tree', '--root', '-p', '--no-commit-id', '-m', '--first-parent', '--unified=0', '--no-color', '--no-ext-diff', commit]);
  return parseAddedLinesFromDiff(diff, rules);
}

export function scanRange({ repoRoot = ROOT, base, head, rules = RULES }) {
  const compareBase = resolveMergeBase(repoRoot, base, head) ?? base;
  const findings = [];
  // 不只比较端点树：逐个扫描本次新增可达提交，覆盖“先加入、后删除”的历史秘密。
  const commits = String(git(repoRoot, ['rev-list', '--reverse', `${compareBase}..${head}`]))
    .split(/\r?\n/)
    .filter(Boolean);
  for (const commit of commits) {
    findings.push(...scanCommit({ repoRoot, commit, rules }));
  }
  // 最终树的新增/改名目标（--no-renames 把改名视为新增路径）仍按目标路径作用域检查。
  findings.push(...scanAddedBlobs(repoRoot, compareBase, head, rules));
  return dedupe(findings);
}

export function scanPrePush({ repoRoot = ROOT, input, rules = RULES } = {}) {
  const findings = [];
  for (const line of String(input ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    void localRef;
    void remoteRef;
    const zero = /^0+$/.test(remoteSha);
    if (!zero) {
      // 远端分支已存在：按 merge-base 扫描本地新推的可达提交与最终树；
      // 分支更新/强推但端点干净时，历史提交里的秘密仍会被抓住。
      findings.push(...scanRange({ repoRoot, base: remoteSha, head: localSha, rules }));
      continue;
    }
    let commits;
    try {
      commits = git(repoRoot, ['rev-list', localSha, '--not', '--remotes']).split(/\r?\n/).filter(Boolean);
    } catch {
      commits = [localSha];
    }
    for (const commit of commits) findings.push(...scanCommit({ repoRoot, commit, rules }));
    // 新分支的 commit diff-tree 未启用改名折叠，改名目标会按新增行扫描；
    // 若提交本身是合并提交，--first-parent 也已覆盖第一父差异。
  }
  return dedupe(findings);
}

function dedupe(findings) {
  const seen = new Set();
  const out = [];
  for (const finding of findings) {
    const key = `${finding.rule}\0${finding.file}\0${finding.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(finding);
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
}

function main() {
  const args = process.argv.slice(2);
  const options = { repoRoot: ROOT, mode: null, base: null, head: null, files: [], json: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--repo') options.repoRoot = path.resolve(args[++index] ?? '.');
    else if (arg === '--staged') options.mode = 'staged';
    else if (arg === '--pre-push') options.mode = 'pre-push';
    else if (arg === '--range') {
      options.mode = 'range';
      const value = args[++index] ?? '';
      const parts = value.split('..');
      if (parts.length !== 2) {
        console.error('scan-secrets: --range 需要 <base>..<head>');
        process.exit(2);
      }
      [options.base, options.head] = parts;
    } else if (arg === '--base') options.base = args[++index] ?? null;
    else if (arg === '--head') options.head = args[++index] ?? null;
    else if (arg === '--files') {
      options.mode = 'files';
      while (index + 1 < args.length && !args[index + 1].startsWith('--')) options.files.push(args[++index]);
    } else if (arg === '--json') options.json = true;
    else {
      console.error(`scan-secrets: 未知参数 ${arg}`);
      process.exit(2);
    }
  }
  let findings = [];
  try {
    if (options.mode === 'files') {
      if (options.files.length === 0) throw new Error('--files 需要至少一个路径');
      findings = scanFiles(options.repoRoot, options.files);
    } else if (options.mode === 'staged') {
      findings = scanStaged({ repoRoot: options.repoRoot });
    } else if (options.mode === 'pre-push') {
      findings = scanPrePush({ repoRoot: options.repoRoot, input: readFileSync(0, 'utf8') });
    } else if (options.base !== null && options.head !== null) {
      findings = scanRange({ repoRoot: options.repoRoot, base: options.base, head: options.head });
    } else {
      console.error('scan-secrets: 需要 --staged / --range / --base+--head / --files / --pre-push');
      process.exit(2);
    }
  } catch (error) {
    console.error(`scan-secrets: 检查异常：${error.message}`);
    process.exit(2);
  }
  findings = dedupe(findings);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: findings.length === 0, findings }, null, 2)}\n`);
  } else if (findings.length === 0) {
    console.log('secret-scan ok: 0 findings');
  } else {
    console.error(`secret-scan FAILED: ${findings.length} finding(s)（只显示规则名与位置，不回显内容）`);
    for (const finding of findings) {
      console.error(`${finding.rule}: ${finding.file}:${finding.line}`);
    }
  }
  process.exit(findings.length === 0 ? 0 : 1);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
