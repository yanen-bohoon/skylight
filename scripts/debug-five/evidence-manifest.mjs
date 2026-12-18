#!/usr/bin/env node
/**
 * Phase 2A 证据 manifest + `git cat-file -e` 核验。
 *
 * 只读证据文件与 git 对象；调用方必须显式给 GIT_DIR/GIT_WORK_TREE（WSL 下 worktree
 * 的 .git 文件是 Windows 路径，直接 git 会 128）。manifest 记录 HEAD、证据 JSON 的
 * checks 数和每个文件的 sha256；check 文件逐项记录 git 对象是否存在。
 *
 * 用法：
 *   GIT_DIR=<worktree gitdir> GIT_WORK_TREE=<worktree> \
 *     node scripts/debug-five/evidence-manifest.mjs
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(import.meta.dirname, '..', '..');
const PHASE = process.argv.includes('--phase') ? process.argv[process.argv.indexOf('--phase') + 1] : '2a';
const OUT = PHASE === '2b'
  ? join(ROOT, 'deliverables', 'evidence', 'debug-five', 'phase2b', 'run-final')
  : join(ROOT, 'deliverables', 'evidence', 'debug-five', 'phase2a', 'run-final3');
const EVIDENCE = join(OUT, PHASE === '2b' ? 's3-phase2b.json' : 's3-phase2a.json');
const FILES_2A = [
  'specs/debug-five-tools-contract.md',
  'host/debug-tool-service.js',
  'host/debug-openocd-adapter.js',
  'host/debug-grants.js',
  'host/debug-elf.js',
  'host/debug-tools-contract.js',
  'host/mcp-face.js',
  'host/host-server.js',
  'host/host-audit.js',
  'mcp/proxy.mjs',
  'mcp/host-client.mjs',
  'scripts/debug-five/run-s3-phase2a.mjs',
  'scripts/debug-five/grant.mjs',
  'scripts/debug-five/budget.mjs',
  'test/debug-five-tools.test.mjs',
  'test/debug-grants.test.mjs',
  'test/mcp-proxy.test.mjs',
  'deliverables/U-调试专项-五工具-第二阶段A.md',
  'deliverables/evidence/debug-five/budget.txt',
  'deliverables/evidence/debug-five/budget.json',
  'deliverables/evidence/debug-five/a1-a8-tests.txt',
  'deliverables/evidence/debug-five/phase2a/run-final3/s3-phase2a.json',
  'deliverables/evidence/debug-five/phase2a/run-final3/serial-pre.txt',
  'deliverables/evidence/debug-five/phase2a/run-final3/serial-post.txt',
];
const FILES_2B = [
  'specs/debug-five-tools-contract.md',
  'host/debug-tool-service.js',
  'host/debug-event-source.js',
  'host/debug-experiment-math.js',
  'host/debug-tools-contract.js',
  'host/mcp-face.js',
  'scripts/debug-five/run-s3-phase2b.mjs',
  'test/debug-five-tools.test.mjs',
  'deliverables/U-调试专项-五工具-第二阶段B.md',
  'deliverables/evidence/debug-five/budget.txt',
  'deliverables/evidence/debug-five/budget.json',
  'deliverables/evidence/debug-five/a1-a8-tests.txt',
  'deliverables/evidence/debug-five/full-test-summary-phase2b.txt',
  'deliverables/evidence/debug-five/phase2b/run-final/s3-phase2b.json',
  'deliverables/evidence/debug-five/phase2b/run-final/serial-pre.txt',
  'deliverables/evidence/debug-five/phase2b/run-final/serial-post.txt',
];
const FILES = PHASE === '2b' ? FILES_2B : FILES_2A;

const sha256 = (file) => createHash('sha256').update(readFileSync(join(ROOT, file))).digest('hex');
const git = (args) => spawnSync('git', args, {
  cwd: ROOT,
  env: process.env,
  encoding: 'utf8',
  timeout: 10_000,
});
const head = git(['rev-parse', 'HEAD']);
if (head.status !== 0) {
  process.stderr.write(`git rev-parse failed: ${head.stderr}\n`);
  process.exit(1);
}
const headHash = head.stdout.trim();
const evidence = JSON.parse(readFileSync(EVIDENCE, 'utf8'));
const entries = FILES.map((file) => ({ file, bytes: readFileSync(join(ROOT, file)).length, sha256: sha256(file) }));
const checkLines = [];
let missing = 0;
for (const entry of entries) {
  const exists = git(['cat-file', '-e', `HEAD:${entry.file}`]);
  const ok = exists.status === 0;
  if (!ok) missing += 1;
  checkLines.push(`${ok ? 'OK' : 'MISSING'} ${entry.file}`);
}
const manifest = {
  phase: PHASE === '2b' ? '2B' : '2A',
  gitHead: headHash,
  evidenceChecks: evidence.checks?.length ?? null,
  evidenceFailures: evidence.checks?.filter((row) => row.ok !== true).length ?? null,
  files: entries,
  missingGitObjects: missing,
};
writeFileSync(join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
writeFileSync(join(OUT, 'git-cat-file-check.txt'), `${checkLines.join('\n')}\n`, 'utf8');
process.stdout.write(`${JSON.stringify({ ok: missing === 0, gitHead: headHash, files: entries.length, missing })}\n`);
if (missing !== 0) process.exitCode = 1;
