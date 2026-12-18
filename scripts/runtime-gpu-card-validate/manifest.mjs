#!/usr/bin/env node
// 证据清单：复用 runtime-gpu-diagnose/manifest.mjs 生成 sha256-manifest.json，
// 再逐文件复算校验；另把本轮脚本/配置与报告哈希写入 scripts-manifest.json。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const EVIDENCE = resolve(option('evidence', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-card-validate')));
const MANIFEST_SCRIPT = join(SCRIPT_ROOT, '..', 'runtime-gpu-diagnose', 'manifest.mjs');
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

function hashFile(path) {
  const bytes = readFileSync(path);
  return { bytes: bytes.length, sha256: sha256(bytes) };
}

// 先写脚本/配置/报告清单，再让共享 manifest 把它一起纳入。
const scriptFiles = [
  'config.json',
  'README.md',
  'prepare.mjs',
  'shell-probe.mjs',
  'early-observe.js',
  'early-observe-preload.mjs',
  'observe-first-paint.mjs',
  'summarize.mjs',
  'version-check.mjs',
  'manifest.mjs',
].filter(name => existsSync(join(SCRIPT_ROOT, name)));
const sharedFiles = [
  join(SCRIPT_ROOT, '..', 'runtime-gpu-diagnose', 'sampler.ps1'),
  join(SCRIPT_ROOT, '..', 'runtime-gpu-diagnose', 'probe-common.mjs'),
  join(SCRIPT_ROOT, '..', 'runtime-gpu-diagnose', 'version-check.mjs'),
  join(SCRIPT_ROOT, '..', 'runtime-gpu-diagnose', 'manifest.mjs'),
  join(SCRIPT_ROOT, '..', 'runtime-perf', 'prepare.mjs'),
  join(SCRIPT_ROOT, '..', 'runtime-perf', 'fixture.mjs'),
  join(SCRIPT_ROOT, '..', 'runtime-perf', 'common.mjs'),
].filter(path => existsSync(path));
const reportPath = join(SCRIPT_ROOT, '..', '..', 'deliverables', 'U-GPU设备卡首绘验证-报告.md');
const scriptManifest = {
  schema: 'skylight-gpu-card-validate-scripts/1',
  generatedAt: new Date().toISOString(),
  local: Object.fromEntries(scriptFiles.map(name => [name, hashFile(join(SCRIPT_ROOT, name))])),
  shared: Object.fromEntries(sharedFiles.map(path => [relative(join(SCRIPT_ROOT, '..', '..'), path).replaceAll('\\', '/'), hashFile(path)])),
  report: existsSync(reportPath) ? { path: relative(join(SCRIPT_ROOT, '..', '..'), reportPath).replaceAll('\\', '/'), ...hashFile(reportPath) } : null,
};
writeFileSync(join(EVIDENCE, 'scripts-manifest.json'), `${JSON.stringify(scriptManifest, null, 2)}\n`);
const reportHash = scriptManifest.report;
if (reportHash !== null) writeFileSync(join(EVIDENCE, 'report.sha256.txt'), `${reportHash.sha256}  U-GPU设备卡首绘验证-报告.md\n`);

// 先删掉上一次的校验输出：它是校验器自身的产物，不列入 sha256-manifest（否则写完就自相矛盾）。
try { rmSync(join(EVIDENCE, 'manifest-verify.json'), { force: true }); } catch {}
const result = spawnSync(process.execPath, [MANIFEST_SCRIPT, '--dir', EVIDENCE], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
if (result.status !== 0) throw Error(`shared manifest failed (${result.status}): ${result.stderr || result.stdout}`);
const manifestPath = join(EVIDENCE, 'sha256-manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const expected = new Map(manifest.files.map(row => [row.path, row]));
const problems = [];
const seen = new Set();
const walk = directory => {
  for (const name of readdirSync(directory).sort()) {
    const full = join(directory, name);
    const stat = statSync(full);
    if (stat.isDirectory()) { walk(full); continue; }
    const path = relative(EVIDENCE, full).replaceAll('\\', '/');
    if (path === 'sha256-manifest.json' || path === 'manifest-verify.json') continue;
    seen.add(path);
    const row = expected.get(path);
    if (row === undefined) { problems.push(`missing in manifest: ${path}`); continue; }
    const actual = hashFile(full);
    if (actual.bytes !== row.bytes) problems.push(`bytes mismatch: ${path} ${actual.bytes} != ${row.bytes}`);
    if (actual.sha256 !== row.sha256) problems.push(`sha256 mismatch: ${path}`);
  }
};
walk(EVIDENCE);
for (const path of expected.keys()) if (!seen.has(path)) problems.push(`stale manifest entry: ${path}`);
const verification = {
  schema: 'skylight-gpu-card-validate-manifest-verify/1',
  generatedAt: new Date().toISOString(),
  files: expected.size,
  actualFiles: seen.size,
  ok: problems.length === 0,
  problems,
};
writeFileSync(join(EVIDENCE, 'manifest-verify.json'), `${JSON.stringify(verification, null, 2)}\n`);
console.log(JSON.stringify({ manifest: manifestPath, files: expected.size, ok: verification.ok, problems: problems.length, scripts: scriptFiles.length, shared: sharedFiles.length, report: reportHash?.sha256 ?? null }, null, 2));
if (problems.length > 0) process.exit(1);
