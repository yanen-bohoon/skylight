#!/usr/bin/env node
// 版本核对：记录运行/交付基线与产品代码树，确认产品路径未被本任务改动。
// current 默认指向 a9c398c（配置的期望 main），不随 worker 分支提交漂移。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const CURRENT = option('current', CONFIG.versions.expectedMain);
const PRODUCT = option('product', CONFIG.versions.product);
const EVIDENCE = resolve(option('evidence', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-log-viewport')));
const OUT = join(EVIDENCE, 'version-check.json');
const PRODUCT_PATHS = ['app', 'host', 'mcp', 'shell', 'client-src', 'client.js', 'package.json', 'package-lock.json'];

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const gitBuffer = (...gitArgs) => execFileSync('git', gitArgs, { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });

const result = {
  schema: 'skylight-gpu-log-viewport-version-check/1',
  generatedAt: new Date().toISOString(),
  repo: '<repo>',
  expectedMain: { commit: CONFIG.versions.expectedMain, subject: CONFIG.versions.expectedMainSubject ?? null },
  current: { input: CURRENT, commit: git('rev-parse', `${CURRENT}^{commit}`), subject: git('log', '-1', '--format=%s', CURRENT) },
  product: { input: PRODUCT, commit: git('rev-parse', `${PRODUCT}^{commit}`), tree: git('rev-parse', `${PRODUCT}^{tree}`), subject: git('log', '-1', '--format=%s', PRODUCT) },
  worker: { head: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD') },
  productPaths: PRODUCT_PATHS,
  productDiffNameOnly: git('diff', '--name-only', `${PRODUCT}..${CURRENT}`, '--', ...PRODUCT_PATHS).split('\n').filter(Boolean),
  productDiffStat: git('diff', '--stat', `${PRODUCT}..${CURRENT}`, '--', ...PRODUCT_PATHS),
  dirtyProductPaths: git('status', '--porcelain', '--', ...PRODUCT_PATHS).split('\n').filter(Boolean),
  attributionHashes: Object.fromEntries(['client.js', 'shell/main.mjs', 'client-src/lib/log-viewport.js'].map(path => {
    const bytes = gitBuffer('cat-file', 'blob', `${PRODUCT}:${path}`);
    return [path, sha256(bytes)];
  })),
};
result.mainAsExpected = result.current.commit === CONFIG.versions.expectedMain;
result.productTreeEqual = result.productDiffNameOnly.length === 0;
result.productWorkingTreeClean = result.dirtyProductPaths.length === 0;

const snapshotPath = join(EVIDENCE, 'snapshot.json');
if (existsSync(snapshotPath)) {
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  result.snapshot = {
    schema: snapshot.schema,
    commit: snapshot.commit,
    baselineOverscan: snapshot.baselineOverscan,
    snapshots: snapshot.snapshots.map(row => ({
      condition: row.condition,
      label: row.label,
      overscan: row.overscan,
      commit: row.commit,
      tree: row.tree,
      archiveSha256: row.archiveSha256,
      clientSha256: row.clientSha256 ?? null,
      variant: row.variant === null ? null : {
        modifiedPaths: row.variant.modifiedPaths,
        parameter: row.variant.parameter,
        beforeSha256: row.variant.files?.['client.js']?.beforeSha256 ?? null,
        afterSha256: row.variant.files?.['client.js']?.afterSha256 ?? null,
        diff: row.variant.diff ?? null,
      },
    })),
  };
  result.snapshotsMatchProduct = result.snapshot.snapshots.every(row => row.commit === result.product.commit && row.tree === result.product.tree);
} else {
  result.snapshot = null;
  result.snapshotsMatchProduct = false;
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({
  mainAsExpected: result.mainAsExpected,
  productTreeEqual: result.productTreeEqual,
  productWorkingTreeClean: result.productWorkingTreeClean,
  snapshotsMatchProduct: result.snapshotsMatchProduct,
  current: result.current.commit.slice(0, 8),
  product: result.product.commit.slice(0, 8),
  workerHead: result.worker.head.slice(0, 8),
}));
if (!result.productTreeEqual || !result.productWorkingTreeClean || !result.snapshotsMatchProduct) process.exit(1);
