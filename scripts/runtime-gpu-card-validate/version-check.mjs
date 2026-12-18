#!/usr/bin/env node
// 版本核对：复用 runtime-gpu-diagnose/version-check.mjs（不修改其语义），补充本轮的
// expectedMain / 快照 B marker / 工作区分支，输出一份可直接进证据的 version-check.json。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const CONFIG_PATH = resolve(option('config', join(SCRIPT_ROOT, 'config.json')));
const CONFIG = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
const REPO = resolve(option('repo', join(SCRIPT_ROOT, '..', '..')));
const EVIDENCE = resolve(option('evidence', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-card-validate')));
const CHECK = join(SCRIPT_ROOT, '..', 'runtime-gpu-diagnose', 'version-check.mjs');
const OUT = join(EVIDENCE, 'version-check.json');
const TMP = join(EVIDENCE, '.version-check-runtime-gpu-diagnose.json');
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
if (!existsSync(CHECK)) throw Error(`runtime-gpu-diagnose/version-check.mjs missing: ${CHECK}`);
mkdirSync(EVIDENCE, { recursive: true });
const result = spawnSync(process.execPath, [
  CHECK,
  '--repo', REPO,
  '--current', 'HEAD',
  '--base', CONFIG.versions.product,
  '--out', TMP,
], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
if (result.status !== 0) throw Error(`version-check failed (${result.status}): ${result.stderr || result.stdout}`);
const base = JSON.parse(readFileSync(TMP, 'utf8'));
const markerPath = join(EVIDENCE, 'snapshots', 'B', '.baseline-source.json');
const versionPath = join(EVIDENCE, 'snapshots', 'B', 'version-marker.json');
const marker = existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, 'utf8')) : null;
const version = existsSync(versionPath) ? JSON.parse(readFileSync(versionPath, 'utf8')) : null;
const git = (...gitArgs) => {
  const spawned = spawnSync('git', gitArgs, { cwd: REPO, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return spawned.status === 0 ? spawned.stdout.trim() : null;
};
const expectedMain = CONFIG.versions.expectedMain;
const output = {
  schema: 'skylight-gpu-card-validate-version-check/1',
  generatedAt: new Date().toISOString(),
  expectedMain: { commit: expectedMain, subject: CONFIG.versions.expectedMainSubject ?? null },
  main: {
    commit: base.current.commit,
    subject: base.current.subject,
    matchesExpected: base.current.commit === expectedMain,
    branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
    head: git('rev-parse', 'HEAD'),
  },
  product: {
    commit: base.base.commit,
    productPaths: base.productPaths,
    productDiffStat: base.productDiffStat,
    productDiffNameOnly: base.productDiffNameOnly,
    productTreeEqual: base.productTreeEqual,
  },
  snapshot: marker === null ? null : {
    label: marker.label,
    commit: marker.commit,
    tree: marker.tree,
    archiveSha256: marker.archiveSha256,
    fileCount: marker.fileCount,
    packageVersion: version?.packageVersion ?? null,
    attributionHashes: version?.attributionHashes ?? null,
  },
  snapshotMatchesProduct: marker === null ? null : marker.commit === base.base.commit,
  runtimeGpuDiagnose: {
    schema: base.schema,
    generatedAt: base.generatedAt,
    before: base.before,
    attributionHashes: base.attributionHashes,
    source: 'scripts/runtime-gpu-diagnose/version-check.mjs',
  },
  config: { path: CONFIG_PATH, sha256: sha256(readFileSync(CONFIG_PATH)) },
  conclusion: {
    mainAsExpected: base.current.commit === expectedMain,
    productTreeEquivalentToProductCommit: base.productTreeEqual === true,
    snapshotIsProductCommit: marker !== null && marker.commit === base.base.commit,
  },
};
writeFileSync(OUT, `${JSON.stringify(output, null, 2)}\n`);
try { rmSync(TMP, { force: true }); } catch {}
console.log(JSON.stringify({ out: OUT, conclusion: output.conclusion, main: output.main, product: output.product }, null, 2));
