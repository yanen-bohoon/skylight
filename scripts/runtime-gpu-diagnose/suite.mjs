#!/usr/bin/env node
// 诊断矩阵执行器：按固定顺序串行跑 A/B 冷启动、日志、对照与观察器实验。
// 只编排 run.mjs；不修改产品、不安装依赖。失败轮保留并记录，不静默剔除。
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { tmpdir, cpus, totalmem, release } from 'node:os';

const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const EVIDENCE = resolve(option('evidence', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-diagnose')));
const SNAPSHOTS = resolve(option('snapshots', join(tmpdir(), 'skylight-gpu-diag')));
const RUNTIME_PERF = resolve(option('runtime-perf', join(SCRIPT_ROOT, '..', 'runtime-perf')));
const CONFIG = resolve(option('config', join(SCRIPT_ROOT, 'config.json')));
const ONLY = option('only', '');
const RUNNER = join(SCRIPT_ROOT, 'run.mjs');
const RUNS = join(EVIDENCE, 'runs');
mkdirSync(RUNS, { recursive: true });
mkdirSync(join(EVIDENCE, 'snapshots'), { recursive: true });
mkdirSync(join(EVIDENCE, 'logs'), { recursive: true });
mkdirSync(join(EVIDENCE, 'series'), { recursive: true });

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const snapA = join(SNAPSHOTS, 'snap-A');
const snapB = join(SNAPSHOTS, 'snap-B');
for (const required of [snapA, snapB]) if (!existsSync(join(required, '.baseline-source.json'))) throw Error(`snapshot missing: ${required}`);

function snapshotInfo(dir) {
  const marker = JSON.parse(readFileSync(join(dir, '.baseline-source.json'), 'utf8'));
  const version = JSON.parse(readFileSync(join(dir, 'version-marker.json'), 'utf8'));
  return { dir: '<temp>', label: marker.label, commit: marker.commit, tree: marker.tree, archiveSha256: marker.archiveSha256, fileCount: marker.fileCount, packageVersion: version.packageVersion, attributionHashes: version.attributionHashes };
}
function copySnapshotProvenance(name, dir) {
  const target = join(EVIDENCE, 'snapshots', name);
  mkdirSync(target, { recursive: true });
  for (const file of ['.baseline-source.json', 'version-marker.json', 'variant.json']) {
    if (existsSync(join(dir, file))) copyFileSync(join(dir, file), join(target, file));
  }
  const windowPath = join(dir, 'shell', 'window.html');
  return { marker: snapshotInfo(dir), windowHtmlSha256: existsSync(windowPath) ? sha256(readFileSync(windowPath)) : null, variant: existsSync(join(dir, 'variant.json')) ? JSON.parse(readFileSync(join(dir, 'variant.json'), 'utf8')) : null };
}

function psJson(code) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${code}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 }).trim();
    return out === '' ? null : JSON.parse(out);
  } catch (error) { return { error: String(error) }; }
}
function noise() {
  return psJson(`$cpu=(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime; $e=@(Get-Process -Name electron -ErrorAction SilentlyContinue).Count; $a=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Select-Object Name,DedicatedUsage,SharedUsage,TotalCommitted); @{at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();cpuPercent=$cpu;electronCount=$e;adapters=$a} | ConvertTo-Json -Depth 4 -Compress`);
}

const variants = {
  hideDevice: join(SNAPSHOTS, 'variant-B-hide-device'),
  hideBody: join(SNAPSHOTS, 'variant-B-hide-body'),
};
for (const [name, dir] of Object.entries(variants)) if (!existsSync(join(dir, 'variant.json'))) throw Error(`variant missing: ${name} -> ${dir}`);

const MATRIX = [
  ['A-cold-r1', 'A', snapA, ['--mode', 'cold', '--idle-ms', '30000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-cold-r1', 'B', snapB, ['--mode', 'cold', '--idle-ms', '30000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-cold-r2', 'B', snapB, ['--mode', 'cold', '--idle-ms', '30000', '--post-ms', '0', '--observer', 'sampler']],
  ['A-cold-r2', 'A', snapA, ['--mode', 'cold', '--idle-ms', '30000', '--post-ms', '0', '--observer', 'sampler']],
  ['blank-r1', 'B', snapB, ['--mode', 'blank', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'sampler']],
  ['blank-r2', 'B', snapB, ['--mode', 'blank', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-hide-device-r1', 'B', variants.hideDevice, ['--mode', 'cold', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-hide-device-r2', 'B', variants.hideDevice, ['--mode', 'cold', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-hide-body-r1', 'B', variants.hideBody, ['--mode', 'cold', '--idle-ms', '12000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-switch-raster-off', 'B', snapB, ['--mode', 'cold', '--idle-ms', '12000', '--post-ms', '0', '--observer', 'sampler', '--switch', 'disable-gpu-rasterization']],
  ['B-switch-compositing-off', 'B', snapB, ['--mode', 'cold', '--idle-ms', '12000', '--post-ms', '0', '--observer', 'sampler', '--switch', 'disable-gpu-compositing']],
  ['B-switch-lcd-text-off', 'B', snapB, ['--mode', 'cold', '--idle-ms', '12000', '--post-ms', '0', '--observer', 'sampler', '--switch', 'disable-lcd-text']],
  ['A-log-r1', 'A', snapA, ['--mode', 'log', '--idle-ms', '10000', '--feed-count', '1000', '--feed-delay', '2', '--feed2-count', '1000', '--feed2-delay', '0', '--post-ms', '60000', '--observer', 'sampler']],
  ['B-log-r1', 'B', snapB, ['--mode', 'log', '--idle-ms', '10000', '--feed-count', '1000', '--feed-delay', '2', '--feed2-count', '1000', '--feed2-delay', '0', '--post-ms', '60000', '--observer', 'sampler']],
  ['B-log-r2', 'B', snapB, ['--mode', 'log', '--idle-ms', '10000', '--feed-count', '1000', '--feed-delay', '2', '--feed2-count', '1000', '--feed2-delay', '0', '--post-ms', '60000', '--observer', 'sampler']],
  ['A-log-r2', 'A', snapA, ['--mode', 'log', '--idle-ms', '10000', '--feed-count', '1000', '--feed-delay', '2', '--feed2-count', '1000', '--feed2-delay', '0', '--post-ms', '60000', '--observer', 'sampler']],
  ['A-session-empty-r1', 'A', snapA, ['--mode', 'session-empty', '--idle-ms', '10000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-session-empty-r1', 'B', snapB, ['--mode', 'session-empty', '--idle-ms', '10000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-observer-full', 'B', snapB, ['--mode', 'session-empty', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'full']],
  ['B-observer-sampler', 'B', snapB, ['--mode', 'session-empty', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-observer-off', 'B', snapB, ['--mode', 'session-empty', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'off']],
  ['B-observer-shot', 'B', snapB, ['--mode', 'session-empty', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'sampler', '--screenshots']],
  ['B-observer-midshot', 'B', snapB, ['--mode', 'session-empty', '--idle-ms', '15000', '--post-ms', '0', '--observer', 'sampler', '--screenshot-mid']],
  ['A-reopen', 'A', snapA, ['--mode', 'reopen', '--idle-ms', '10000', '--reopen-idle-ms', '10000', '--post-ms', '0', '--observer', 'sampler']],
  ['B-reopen', 'B', snapB, ['--mode', 'reopen', '--idle-ms', '10000', '--reopen-idle-ms', '10000', '--post-ms', '0', '--observer', 'sampler']],
  ['A-size-1024x640', 'A', snapA, ['--mode', 'cold', '--idle-ms', '12000', '--post-ms', '0', '--observer', 'sampler', '--set-content', '1024x640']],
  ['B-size-1024x640', 'B', snapB, ['--mode', 'cold', '--idle-ms', '12000', '--post-ms', '0', '--observer', 'sampler', '--set-content', '1024x640']],
  ['A-size-1600x900', 'A', snapA, ['--mode', 'cold', '--idle-ms', '12000', '--post-ms', '0', '--observer', 'sampler', '--set-content', '1600x900']],
  ['B-size-1600x900', 'B', snapB, ['--mode', 'cold', '--idle-ms', '12000', '--post-ms', '0', '--observer', 'sampler', '--set-content', '1600x900']],
];

const order = {
  schema: 'skylight-gpu-diagnose-run-order/1',
  startedAt: new Date().toISOString(),
  evidence: '<evidence>',
  snapshots: {
    A: copySnapshotProvenance('A', snapA),
    B: copySnapshotProvenance('B', snapB),
  },
  variants: {
    hideDevice: copySnapshotProvenance('variant-B-hide-device', variants.hideDevice),
    hideBody: copySnapshotProvenance('variant-B-hide-body', variants.hideBody),
  },
  environment: {
    node: process.version,
    platform: process.platform,
    cpus: cpus().length,
    totalmem: totalmem(),
    release: release(),
    runtimePerf: RUNTIME_PERF,
    config: CONFIG,
    configSha256: sha256(readFileSync(CONFIG)),
    noiseBefore: noise(),
  },
  runs: [],
};
console.log(`planned ${MATRIX.length} runs`);

for (const [name, label, snapshot, extra] of MATRIX) {
  if (ONLY !== '' && !name.includes(ONLY)) continue;
  const runDir = join(RUNS, name);
  if (existsSync(runDir)) throw Error(`run dir exists: ${runDir}`);
  const logPath = join(EVIDENCE, 'logs', `${name}.log`);
  const commandArgs = [
    RUNNER,
    '--config', CONFIG,
    '--snapshot', snapshot,
    '--label', label,
    '--run-name', name,
    '--out', RUNS,
    '--runtime-perf', RUNTIME_PERF,
    '--interval', '500',
    ...extra,
  ];
  const entry = { index: order.runs.length + 1, name, label, mode: extra[extra.indexOf('--mode') + 1], snapshot: { label, path: '<snapshot>' }, args: extra, startedAt: new Date().toISOString(), noiseBefore: noise() };
  const started = Date.now();
  const child = spawnSync(process.execPath, commandArgs, { encoding: 'utf8', windowsHide: true, timeout: 360000, maxBuffer: 64 * 1024 * 1024 });
  entry.finishedAt = new Date().toISOString();
  entry.wallMs = Date.now() - started;
  entry.exitCode = child.status;
  entry.signal = child.signal;
  entry.log = `logs/${name}.log`;
  entry.stdoutTail = (child.stdout ?? '').trim().split('\n').slice(-5);
  entry.stderrTail = (child.stderr ?? '').trim().split('\n').slice(-10);
  entry.noiseAfter = noise();
  writeFileSync(logPath, `${child.stdout ?? ''}${child.stderr ?? ''}`);
  order.runs.push(entry);
  writeFileSync(join(EVIDENCE, 'run-order.json'), `${JSON.stringify(order, null, 2)}\n`);
  console.log(JSON.stringify({ index: entry.index, name, exitCode: entry.exitCode, wallMs: entry.wallMs }));
  if (entry.exitCode !== 0) console.error(`run failed: ${name} (exit ${entry.exitCode})`);
}
order.finishedAt = new Date().toISOString();
writeFileSync(join(EVIDENCE, 'run-order.json'), `${JSON.stringify(order, null, 2)}\n`);
console.log(JSON.stringify({ runs: order.runs.length, failures: order.runs.filter(run => run.exitCode !== 0).map(run => run.name), finishedAt: order.finishedAt }));
