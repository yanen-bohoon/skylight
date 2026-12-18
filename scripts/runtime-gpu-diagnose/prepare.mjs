#!/usr/bin/env node
// 准备只读 A/B 快照与诊断变体（可写副本，只注入 CSS）。
// 复用 scripts/runtime-perf/prepare.mjs 的导出/校验逻辑；不安装依赖。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const RUNTIME_PERF = resolve(option('runtime-perf', join(SCRIPT_ROOT, '..', 'runtime-perf')));
const OUT = resolve(option('out', join(process.env.TEMP ?? '.', 'skylight-gpu-diag')));
const NODE_MODULES = resolve(option('node-modules', join(RUNTIME_PERF, '..', '..', 'node_modules')));
const PREPARE = join(RUNTIME_PERF, 'prepare.mjs');
const VARIANT = join(SCRIPT_ROOT, 'variant.mjs');
const VERSIONS = {
  A: option('a', 'ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40'),
  B: option('b', 'f1630e0252bc4f6054f33adf46f40b464a3259e3'),
};
if (!existsSync(PREPARE)) throw Error(`runtime-perf prepare.mjs missing: ${PREPARE}`);
mkdirSync(OUT, { recursive: true });

function run(command, commandArgs) {
  const result = spawnSync(process.execPath, [command, ...commandArgs], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw Error(`${command} failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout;
}
function ensureSnapshot(label, commit) {
  const target = join(OUT, `snap-${label}`);
  if (existsSync(join(target, '.baseline-source.json'))) return { label, target, reused: true };
  run(PREPARE, ['--commit', commit, '--label', label, '--out', target, '--node-modules', NODE_MODULES]);
  return { label, target, reused: false };
}
const snapshots = { A: ensureSnapshot('A', VERSIONS.A), B: ensureSnapshot('B', VERSIONS.B) };
const CSS = {
  'hide-device': '[data-sh-device-summary], [data-sh-device-status], .sh-device-status, .sh-device-status-slot { display:none !important; }',
  'hide-body': 'body > * { display:none !important; }',
  control: '',
};
const variants = {};
for (const [name, css] of Object.entries(CSS)) {
  const target = join(OUT, `variant-B-${name}`);
  if (existsSync(join(target, 'variant.json'))) { variants[name] = { target, reused: true }; continue; }
  run(VARIANT, ['--snapshot', snapshots.B.target, '--out', target, '--label', `B-${name}`, '--css', css]);
  variants[name] = { target, reused: false };
}
for (const entry of Object.values(snapshots)) {
  const marker = JSON.parse(readFileSync(join(entry.target, '.baseline-source.json'), 'utf8'));
  entry.commit = marker.commit;
  entry.tree = marker.tree;
  entry.archiveSha256 = marker.archiveSha256;
}
console.log(JSON.stringify({ out: OUT, snapshots, variants }, null, 2));
