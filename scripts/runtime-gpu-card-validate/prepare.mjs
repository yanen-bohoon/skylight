#!/usr/bin/env node
// 准备只读 B 快照：复用 scripts/runtime-perf/prepare.mjs 的导出/归属校验，只把标记复制进证据。
// 不安装依赖、不写产品仓库；快照本身留在临时目录，证据只保留 marker 与版本摘要。
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const RUNTIME_PERF = resolve(option('runtime-perf', join(SCRIPT_ROOT, '..', 'runtime-perf')));
const PREPARE = join(RUNTIME_PERF, 'prepare.mjs');
const NODE_MODULES = resolve(option('node-modules', join(RUNTIME_PERF, '..', '..', 'node_modules')));
const OUT = resolve(option('out', join(process.env.TEMP ?? '.', 'skylight-gpu-card-validate')));
const EVIDENCE = option('evidence', '');
const LABEL = option('label', 'B');
const COMMIT = option('commit', CONFIG.versions.product);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
if (!existsSync(PREPARE)) throw Error(`runtime-perf prepare.mjs missing: ${PREPARE}`);
if (!existsSync(NODE_MODULES)) throw Error(`node_modules missing: ${NODE_MODULES}`);
mkdirSync(OUT, { recursive: true });
const snapshot = join(OUT, `snap-${LABEL}`);

if (!existsSync(join(snapshot, '.baseline-source.json'))) {
  const result = spawnSync(process.execPath, [
    PREPARE,
    '--commit', COMMIT,
    '--label', LABEL,
    '--out', snapshot,
    '--node-modules', NODE_MODULES,
  ], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw Error(`prepare ${LABEL} failed (${result.status}): ${result.stderr || result.stdout}`);
}
const marker = JSON.parse(readFileSync(join(snapshot, '.baseline-source.json'), 'utf8'));
const version = JSON.parse(readFileSync(join(snapshot, 'version-marker.json'), 'utf8'));
const summary = {
  schema: 'skylight-gpu-card-validate-snapshot/1',
  generatedAt: new Date().toISOString(),
  label: LABEL,
  commit: marker.commit,
  tree: marker.tree,
  archiveSha256: marker.archiveSha256,
  archiveCommitId: marker.archiveCommitId ?? null,
  packageVersion: version.packageVersion ?? null,
  productName: version.productName ?? null,
  fileCount: marker.fileCount,
  createdAt: marker.createdAt,
  config: { path: CONFIG_PATH, sha256: sha256(readFileSync(CONFIG_PATH)) },
  attributionHashes: version.attributionHashes ?? null,
};
if (EVIDENCE !== '') {
  const evidence = resolve(EVIDENCE);
  const target = join(evidence, 'snapshots', LABEL);
  mkdirSync(target, { recursive: true });
  copyFileSync(join(snapshot, '.baseline-source.json'), join(target, '.baseline-source.json'));
  copyFileSync(join(snapshot, 'version-marker.json'), join(target, 'version-marker.json'));
  writeFileSync(join(evidence, 'snapshot.json'), `${JSON.stringify(summary, null, 2)}\n`);
}
console.log(JSON.stringify({ snapshot, ...summary }, null, 2));
