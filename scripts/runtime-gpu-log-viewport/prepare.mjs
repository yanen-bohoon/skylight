#!/usr/bin/env node
// 准备日志视口验证的只读产品快照与两个 overscan 变体。
//
// 复用 scripts/runtime-perf/prepare.mjs 导出 f1630e0（B）；变体只在可写快照副本的
// 已构建 client.js 里替换一处 LOG_OVERSCAN_ROWS 常量。产品仓库、产品源码、测试与
// 安装目录都不改；快照与证据分离，证据只保留 marker/variant 摘要。
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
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
const OUT = resolve(option('out', join(process.env.TEMP ?? '.', 'skylight-gpu-log-viewport')));
const EVIDENCE = resolve(option('evidence', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-log-viewport')));
const COMMIT = option('commit', CONFIG.versions.product);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
if (!existsSync(PREPARE)) throw Error(`runtime-perf prepare.mjs missing: ${PREPARE}`);
if (!existsSync(NODE_MODULES)) throw Error(`node_modules missing: ${NODE_MODULES}`);

mkdirSync(OUT, { recursive: true });
mkdirSync(join(EVIDENCE, 'snapshots'), { recursive: true });

const LV = CONFIG.logViewport;
const baselineOverscan = LV.overscan.baseline;
const levels = LV.overscan.levels.filter(value => value !== baselineOverscan).sort((a, b) => a - b);
const specs = [
  { label: 'B', overscan: baselineOverscan, kind: 'baseline' },
  ...levels.map(value => ({ label: `B-overscan${value}`, overscan: value, kind: 'overscan' })),
];

function prepareSnapshot(spec) {
  const snapshot = join(OUT, `snap-${spec.label}`);
  const markerPath = join(snapshot, '.baseline-source.json');
  if (!existsSync(markerPath)) {
    if (existsSync(snapshot) && readdirSync(snapshot).length !== 0) {
      throw Error(`snapshot dir non-empty but missing marker: ${snapshot}`);
    }
    const result = spawnSync(process.execPath, [
      PREPARE,
      '--commit', COMMIT,
      '--label', spec.label,
      '--out', snapshot,
      '--node-modules', NODE_MODULES,
    ], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0) throw Error(`prepare ${spec.label} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  const version = JSON.parse(readFileSync(join(snapshot, 'version-marker.json'), 'utf8'));
  if (marker.commit !== COMMIT) throw Error(`snapshot ${spec.label} commit mismatch: ${marker.commit} != ${COMMIT}`);
  return { snapshot, marker, version };
}

function snapshotFiles(snapshot) {
  const rows = [];
  const walk = (directory, prefix) => {
    for (const name of readdirSync(directory).sort()) {
      const full = join(directory, name);
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full, rel);
      else rows.push({ path: rel, bytes: stat.size, sha256: sha256(readFileSync(full)) });
    }
  };
  for (const name of ['app', 'host', 'shell', 'mcp', 'client-src', 'locale']) walk(join(snapshot, name), name);
  for (const name of ['client.js', 'package.json', 'package-lock.json']) {
    const full = join(snapshot, name);
    rows.push({ path: name, bytes: statSync(full).size, sha256: sha256(readFileSync(full)) });
  }
  return rows;
}

function patchOverscan(entry, spec) {
  const patch = LV.overscan.patch;
  const clientPath = join(entry.snapshot, patch.file);
  const markerRow = entry.marker.files.find(row => row.path === patch.file);
  if (markerRow === undefined) throw Error(`marker missing ${patch.file}`);
  let before = readFileSync(clientPath, 'utf8');
  const matches = before.split(patch.find).length - 1;
  if (matches !== 1) throw Error(`overscan patch anchor count ${matches} != 1 in ${patch.file}`);
  const replacement = patch.replaceTemplate.replace('{value}', String(spec.overscan));
  const after = before.replace(patch.find, replacement);
  if (after === before) throw Error('overscan patch is a no-op');
  const beforeBytes = Buffer.byteLength(before);
  const afterBytes = Buffer.byteLength(after);
  chmodSync(clientPath, 0o644);
  writeFileSync(clientPath, after);
  chmodSync(clientPath, 0o444);
  const afterSha256 = sha256(readFileSync(clientPath));
  if (afterSha256 !== sha256(Buffer.from(after))) throw Error('overscan patch hash mismatch after write');
  const line = before.slice(0, before.indexOf(patch.find)).split('\n').length;
  const linesBefore = before.split('\n');
  const linesAfter = after.split('\n');
  const diffLines = [];
  for (let index = 0; index < Math.max(linesBefore.length, linesAfter.length); index += 1) {
    if (linesBefore[index] !== linesAfter[index]) {
      diffLines.push({ line: index + 1, before: linesBefore[index] ?? null, after: linesAfter[index] ?? null });
    }
  }
  if (diffLines.length !== 1) throw Error(`overscan patch should change exactly one line, got ${diffLines.length}`);
  const variant = {
    schema: 'skylight-gpu-log-viewport-variant/1',
    label: entry.marker.label,
    kind: 'overscan',
    createdAt: new Date().toISOString(),
    sourceCommit: entry.marker.commit,
    sourceTree: entry.marker.tree,
    sourceArchiveSha256: entry.marker.archiveSha256,
    modifiedPaths: [patch.file],
    files: {
      [patch.file]: {
        beforeBytes,
        beforeSha256: sha256(Buffer.from(before)),
        afterBytes,
        afterSha256,
      },
    },
    parameter: { name: 'LOG_OVERSCAN_ROWS', before: baselineOverscan, after: spec.overscan },
    diff: {
      anchor: patch.find,
      replacement,
      line,
      lines: diffLines,
    },
    note: '只在可写快照副本的已构建 client.js 中替换一处常量；产品仓库与其余快照文件不变。',
  };
  writeFileSync(join(entry.snapshot, 'variant.json'), `${JSON.stringify(variant, null, 2)}\n`);
  return variant;
}

function verifyVariant(entry, spec, variant) {
  if (variant.parameter?.after !== spec.overscan) throw Error(`variant parameter mismatch: ${variant.parameter?.after} != ${spec.overscan}`);
  if (variant.sourceCommit !== entry.marker.commit || variant.sourceTree !== entry.marker.tree) throw Error('variant source mismatch');
  const modified = new Set(variant.modifiedPaths ?? []);
  const expected = new Map();
  for (const row of entry.marker.files) {
    expected.set(row.path, modified.has(row.path) ? variant.files[row.path]?.afterSha256 : row.sha256);
  }
  const actual = new Map(snapshotFiles(entry.snapshot).map(row => [row.path, row.sha256]));
  const changed = [];
  for (const [path, hash] of expected) if (actual.get(path) !== hash) changed.push(path);
  for (const path of actual.keys()) if (!expected.has(path)) changed.push(path);
  if (changed.length !== 0) throw Error(`variant snapshot changed beyond declared paths: ${changed.slice(0, 5)}`);
  return { checked: expected.size, changed };
}

const prepared = [];
for (const spec of specs) {
  const entry = prepareSnapshot(spec);
  let variant = null;
  if (spec.kind === 'overscan') {
    const variantPath = join(entry.snapshot, 'variant.json');
    if (existsSync(variantPath)) {
      variant = JSON.parse(readFileSync(variantPath, 'utf8'));
      verifyVariant(entry, spec, variant);
    } else {
      variant = patchOverscan(entry, spec);
      verifyVariant(entry, spec, variant);
    }
  }
  prepared.push({ spec, entry, variant });
}

const summary = {
  schema: 'skylight-gpu-log-viewport-prepare/1',
  generatedAt: new Date().toISOString(),
  config: { path: CONFIG_PATH, sha256: sha256(readFileSync(CONFIG_PATH)) },
  commit: COMMIT,
  baselineOverscan,
  out: '<temp>',
  snapshots: prepared.map(({ spec, entry, variant }) => ({
    condition: spec.kind === 'baseline' ? 'base-ov8' : `ov${spec.overscan}`,
    label: spec.label,
    kind: spec.kind,
    overscan: spec.overscan,
    commit: entry.marker.commit,
    tree: entry.marker.tree,
    archiveSha256: entry.marker.archiveSha256,
    packageVersion: entry.version.packageVersion ?? null,
    productName: entry.version.productName ?? null,
    fileCount: entry.marker.fileCount,
    clientSha256: variant?.files?.['client.js']?.afterSha256 ?? entry.marker.attributionFiles.find(row => row.path === 'client.js')?.sha256 ?? null,
    variant,
  })),
};
writeFileSync(join(EVIDENCE, 'snapshot.json'), `${JSON.stringify(summary, null, 2)}\n`);
for (const { spec, entry, variant } of prepared) {
  const target = join(EVIDENCE, 'snapshots', spec.label);
  mkdirSync(target, { recursive: true });
  copyFileSync(join(entry.snapshot, '.baseline-source.json'), join(target, '.baseline-source.json'));
  copyFileSync(join(entry.snapshot, 'version-marker.json'), join(target, 'version-marker.json'));
  if (variant !== null) copyFileSync(join(entry.snapshot, 'variant.json'), join(target, 'variant.json'));
}
console.log(JSON.stringify({
  out: '<temp>',
  evidence: EVIDENCE,
  snapshots: prepared.map(({ spec, entry, variant }) => ({
    label: spec.label,
    overscan: spec.overscan,
    commit: entry.marker.commit.slice(0, 8),
    fileCount: entry.marker.fileCount,
    clientSha256: variant?.files?.['client.js']?.afterSha256 ?? entry.marker.attributionFiles.find(row => row.path === 'client.js')?.sha256,
  })),
}, null, 2));
