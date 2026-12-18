#!/usr/bin/env node
// 日志视口验证矩阵执行器：按配置的 3 个循环、每轮 4 个条件串行运行 run.mjs。
// 条件顺序在循环间轮转（拉丁方），失败轮保留并以非零退出停止，不静默剔除。
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { cpus, release, totalmem } from 'node:os';

const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const flag = name => args.includes(`--${name}`);
const CONFIG_PATH = resolve(option('config', join(SCRIPT_ROOT, 'config.json')));
const CONFIG = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
const MATRIX = CONFIG.logViewport?.matrix;
if (MATRIX === undefined) throw Error('config.logViewport.matrix missing');
const SNAPSHOTS = resolve(option('snapshots', join(process.env.TEMP ?? '.', 'skylight-gpu-log-viewport')));
const EVIDENCE = resolve(option('evidence', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-log-viewport')));
const RUNTIME_PERF = resolve(option('runtime-perf', join(SCRIPT_ROOT, '..', 'runtime-perf')));
const RUNNER = join(SCRIPT_ROOT, 'run.mjs');
const ONLY = option('only', '');
const KEEP_GOING = flag('keep-going');
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const RUNS = join(EVIDENCE, 'runs');
mkdirSync(RUNS, { recursive: true });
mkdirSync(join(EVIDENCE, 'logs'), { recursive: true });
mkdirSync(join(EVIDENCE, 'snapshots'), { recursive: true });

const conditions = MATRIX.conditions ?? {};
const cycles = MATRIX.cycles ?? [];
if (!Array.isArray(cycles) || cycles.length !== (MATRIX.repetitions ?? 3)) {
  throw Error(`matrix.cycles count must equal repetitions: ${cycles.length} != ${MATRIX.repetitions}`);
}
for (const cycle of cycles) {
  for (const name of cycle) if (conditions[name] === undefined) throw Error(`unknown condition in matrix: ${name}`);
  for (const name of Object.keys(conditions)) if (!cycle.includes(name)) throw Error(`cycle missing condition ${name}`);
}

function snapshotInfo(label) {
  const dir = join(SNAPSHOTS, `snap-${label}`);
  const markerPath = join(dir, '.baseline-source.json');
  const versionPath = join(dir, 'version-marker.json');
  if (!existsSync(markerPath)) throw Error(`snapshot missing: ${dir}`);
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  const version = JSON.parse(readFileSync(versionPath, 'utf8'));
  const variantPath = join(dir, 'variant.json');
  const variant = existsSync(variantPath) ? JSON.parse(readFileSync(variantPath, 'utf8')) : null;
  return { dir: `<temp>/snap-${label}`, marker, version, variant };
}

const snapshots = {};
for (const [name, spec] of Object.entries(conditions)) {
  if (snapshots[spec.snapshot] === undefined) snapshots[spec.snapshot] = snapshotInfo(spec.snapshot);
  const entry = snapshots[spec.snapshot];
  if (entry.marker.commit !== CONFIG.versions.product) throw Error(`snapshot ${spec.snapshot} commit mismatch`);
  if (Number(spec.overscan) === Number(CONFIG.logViewport.overscan.baseline)) {
    if (entry.variant !== null) throw Error(`baseline condition ${name} uses a variant snapshot`);
  } else {
    if (entry.variant === null) throw Error(`overscan condition ${name} missing variant.json`);
    if (entry.variant.parameter?.after !== spec.overscan) throw Error(`variant overscan mismatch for ${name}: ${entry.variant.parameter?.after} != ${spec.overscan}`);
  }
}

function psJson(code) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${code}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 }).trim();
    return out === '' ? null : JSON.parse(out);
  } catch (error) {
    return { error: String(error) };
  }
}
function noise() {
  return psJson(`$cpu=(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime; $e=@(Get-Process -Name electron -ErrorAction SilentlyContinue).Count; $a=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Select-Object Name,DedicatedUsage,SharedUsage,TotalCommitted); @{at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();cpuPercent=$cpu;electronCount=$e;adapters=$a} | ConvertTo-Json -Depth 4 -Compress`);
}

const planned = [];
for (let cycleIndex = 0; cycleIndex < cycles.length; cycleIndex += 1) {
  for (let position = 0; position < cycles[cycleIndex].length; position += 1) {
    const condition = cycles[cycleIndex][position];
    const spec = conditions[condition];
    planned.push({
      index: planned.length + 1,
      cycle: cycleIndex + 1,
      position: position + 1,
      condition,
      role: spec.role ?? null,
      overscan: spec.overscan,
      content: spec.content,
      snapshotLabel: spec.snapshot,
      runName: `${condition}-r${cycleIndex + 1}`,
    });
  }
}

const order = {
  schema: 'skylight-gpu-log-viewport-run-order/1',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  evidence: '<evidence>',
  config: { path: CONFIG_PATH, sha256: sha256(readFileSync(CONFIG_PATH)) },
  environment: {
    node: process.version,
    platform: process.platform,
    cpus: cpus().length,
    totalmem: totalmem(),
    release: release(),
    runtimePerf: '<repo>/scripts/runtime-perf',
    snapshots: Object.fromEntries(Object.entries(snapshots).map(([label, entry]) => [label, {
      commit: entry.marker.commit,
      tree: entry.marker.tree,
      archiveSha256: entry.marker.archiveSha256,
      label: entry.marker.label,
      packageVersion: entry.version.packageVersion ?? null,
      variant: entry.variant === null ? null : {
        kind: entry.variant.kind ?? null,
        modifiedPaths: entry.variant.modifiedPaths ?? [],
        parameter: entry.variant.parameter ?? null,
        files: entry.variant.files ?? null,
      },
    }])),
    noiseBefore: noise(),
  },
  planned,
  runs: [],
};
writeFileSync(join(EVIDENCE, 'run-order.json'), `${JSON.stringify(order, null, 2)}\n`);
console.log(`planned ${planned.length} runs`);

let failures = 0;
for (const item of planned) {
  if (ONLY !== '' && !item.runName.includes(ONLY)) continue;
  const spec = conditions[item.condition];
  const runDir = join(RUNS, item.runName);
  if (existsSync(runDir)) throw Error(`run dir exists: ${runDir}`);
  const logPath = join(EVIDENCE, 'logs', `${item.runName}.log`);
  const commandArgs = [
    RUNNER,
    '--config', CONFIG_PATH,
    '--snapshot', join(SNAPSHOTS, `snap-${spec.snapshot}`),
    '--label', spec.snapshot,
    '--condition', item.condition,
    '--overscan', String(spec.overscan),
    '--content', spec.content,
    '--run-name', item.runName,
    '--out', RUNS,
    '--runtime-perf', RUNTIME_PERF,
    '--interval', '500',
  ];
  const entry = {
    ...item,
    snapshot: { label: spec.snapshot, path: `<temp>/snap-${spec.snapshot}` },
    args: commandArgs.slice(1),
    startedAt: new Date().toISOString(),
    noiseBefore: noise(),
  };
  const started = Date.now();
  const child = spawnSync(process.execPath, commandArgs, { encoding: 'utf8', windowsHide: true, timeout: 360000, maxBuffer: 64 * 1024 * 1024 });
  entry.finishedAt = new Date().toISOString();
  entry.wallMs = Date.now() - started;
  entry.exitCode = child.status;
  entry.signal = child.signal;
  entry.log = `logs/${item.runName}.log`;
  entry.stdoutTail = (child.stdout ?? '').trim().split('\n').slice(-8);
  entry.stderrTail = (child.stderr ?? '').trim().split('\n').slice(-12);
  entry.noiseAfter = noise();
  entry.runJson = `runs/${item.runName}/run.json`;
  writeFileSync(logPath, `${child.stdout ?? ''}${child.stderr ?? ''}`);
  order.runs.push(entry);
  writeFileSync(join(EVIDENCE, 'run-order.json'), `${JSON.stringify(order, null, 2)}\n`);
  console.log(JSON.stringify({ index: item.index, cycle: item.cycle, condition: item.condition, run: item.runName, exitCode: entry.exitCode, wallMs: entry.wallMs }));
  if (entry.exitCode !== 0) {
    failures += 1;
    console.error(`run failed: ${item.runName} (exit ${entry.exitCode})`);
    if (!KEEP_GOING) break;
  }
}
order.finishedAt = new Date().toISOString();
order.failures = failures;
writeFileSync(join(EVIDENCE, 'run-order.json'), `${JSON.stringify(order, null, 2)}\n`);
console.log(JSON.stringify({ runs: order.runs.length, failures, finishedAt: order.finishedAt }));
process.exit(failures === 0 ? 0 : 1);
