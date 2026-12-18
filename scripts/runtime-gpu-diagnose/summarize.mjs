#!/usr/bin/env node
// 汇总诊断证据：逐轮稳定窗口、逐 PID、A/B 配对差、观察器/重开/尺寸对照。
// 只读原始 run.json 与 samples.ndjson，不重新测量。
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const ROOT = resolve(option('evidence', 'deliverables/evidence/runtime-gpu-diagnose'));
const RUNS = join(ROOT, 'runs');
const OUT_JSON = join(ROOT, option('json', 'summary.json'));
const OUT_MD = join(ROOT, option('md', 'summary.md'));
const OUT_CSV = join(ROOT, 'series');
mkdirSync(OUT_CSV, { recursive: true });

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const readSamples = path => readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; }
});
const median = values => {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (list.length === 0) return null;
  const middle = Math.floor(list.length / 2);
  return list.length % 2 === 0 ? (list[middle - 1] + list[middle]) / 2 : list[middle];
};
const round = (value, digits = 2) => value === null || value === undefined ? null : Math.round(value * 10 ** digits) / 10 ** digits;
const sum = values => values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
const types = ['browser', 'gpu-process', 'renderer', 'utility', 'host-node', 'crashpad-handler'];
const MiB = 1024 * 1024;

function aggregate(sample) {
  const byType = {};
  for (const type of types) byType[type] = { privateBytes: 0, workingSetBytes: 0, dedicatedUsage: 0, sharedUsage: 0, totalCommitted: 0, count: 0 };
  let treePrivate = 0;
  let treeWorkingSet = 0;
  for (const process of sample.processes) {
    const type = types.includes(process.type) ? process.type : 'browser';
    const row = byType[type];
    row.count += 1;
    row.privateBytes += process.privateBytes ?? 0;
    row.workingSetBytes += process.workingSetBytes ?? 0;
    if (process.gpu) {
      row.dedicatedUsage += process.gpu.dedicatedUsage ?? 0;
      row.sharedUsage += process.gpu.sharedUsage ?? 0;
      row.totalCommitted += process.gpu.totalCommitted ?? 0;
    }
    treePrivate += process.privateBytes ?? 0;
    treeWorkingSet += process.workingSetBytes ?? 0;
  }
  return { at: sample.at, tickStartAt: sample.tickStartAt ?? sample.at, treePrivate, treeWorkingSet, byType, foregroundPid: sample.foregroundPid };
}

function windowSamples(samples, start, end) {
  return samples.filter(sample => (sample.tickStartAt ?? sample.at) >= start && sample.at <= end);
}

function statsOf(window) {
  if (window.length === 0) return null;
  const aggregates = window.map(aggregate);
  const gpu = aggregates.map(row => row.byType['gpu-process']);
  const renderer = aggregates.map(row => row.byType.renderer);
  const browser = aggregates.map(row => row.byType.browser);
  const values = {
    gpuPrivateMiB: gpu.map(row => row.privateBytes / MiB),
    gpuWorkingSetMiB: gpu.map(row => row.workingSetBytes / MiB),
    gpuDedicatedMiB: gpu.map(row => row.dedicatedUsage / MiB),
    gpuSharedMiB: gpu.map(row => row.sharedUsage / MiB),
    gpuTotalCommittedMiB: gpu.map(row => row.totalCommitted / MiB),
    rendererPrivateMiB: renderer.map(row => row.privateBytes / MiB),
    browserPrivateMiB: browser.map(row => row.privateBytes / MiB),
    treePrivateMiB: aggregates.map(row => row.treePrivate / MiB),
    treeWorkingSetMiB: aggregates.map(row => row.treeWorkingSet / MiB),
  };
  const summary = { n: window.length, startAt: window[0].tickStartAt ?? window[0].at, endAt: window.at(-1).at };
  for (const [key, list] of Object.entries(values)) {
    summary[key] = { median: round(median(list)), min: round(Math.min(...list)), max: round(Math.max(...list)) };
  }
  const last = window.at(-1);
  summary.processes = last.processes.map(process => ({
    pid: process.pid, ppid: process.ppid, type: process.type,
    privateMiB: round(process.privateBytes / MiB), workingSetMiB: round(process.workingSetBytes / MiB),
    dedicatedMiB: process.gpu ? round(process.gpu.dedicatedUsage / MiB) : null,
    sharedMiB: process.gpu ? round(process.gpu.sharedUsage / MiB) : null,
    visible: process.windowVisible, foreground: process.windowForeground,
    commandLine: process.commandLine ? String(process.commandLine).slice(0, 400) : '',
  }));
  // 空闲斜率：GPU 私有用最小二乘拟合 MiB/s，用来判断是否还在增长。
  if (window.length >= 3) {
    const xs = window.map(sample => ((sample.tickStartAt ?? sample.at) - (window[0].tickStartAt ?? window[0].at)) / 1000);
    const ys = values.gpuPrivateMiB;
    const n = xs.length;
    const meanX = sum(xs) / n;
    const meanY = sum(ys) / n;
    const numerator = xs.reduce((total, x, index) => total + (x - meanX) * (ys[index] - meanY), 0);
    const denominator = xs.reduce((total, x) => total + (x - meanX) ** 2, 0);
    summary.gpuPrivateSlopeMiBPerSec = denominator === 0 ? null : round(numerator / denominator, 4);
  }
  return summary;
}

function phaseAt(phases, name) {
  return phases.find(phase => phase.name === name) ?? null;
}

function stableWindows(run, samples) {
  const phases = run.phases;
  const windows = {};
  const add = (name, start, end) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    const rows = windowSamples(samples, start, end);
    if (rows.length > 0) windows[name] = statsOf(rows);
  };
  const idleStart = phaseAt(phases, 'idle-start')?.at;
  const idleEnd = phaseAt(phases, 'idle-end')?.at;
  if (idleStart && idleEnd) add('idle', Math.max(idleStart + 3000, idleEnd - 8000), idleEnd);
  const firstMount = phaseAt(phases, 'first-mount')?.at;
  if (firstMount) add('first-paint', firstMount, firstMount + 3000);
  const shellSpawn = phaseAt(phases, 'shell-spawn')?.at;
  if (shellSpawn) add('before-shell', shellSpawn - 5000, shellSpawn);
  const feedEnd = phaseAt(phases, 'feed-end')?.at;
  if (feedEnd) add('feed-end', feedEnd - 3000, feedEnd + 500);
  const feed2End = phaseAt(phases, 'feed2-end')?.at;
  if (feed2End) add('burst-settled', feed2End + 1000, feed2End + 5000);
  const holdEnd = phaseAt(phases, 'hold-end')?.at;
  if (holdEnd) add('hold-end', holdEnd - 10000, holdEnd);
  for (const phase of phases) {
    const match = /^reopen-(\d+)-start$/.exec(phase.name);
    if (match) {
      const end = phaseAt(phases, `reopen-${match[1]}-end`)?.at;
      if (end) add(`reopen-${match[1]}`, phase.at + 3000, end);
    }
  }
  return windows;
}

function runNameOf(dir) {
  return dir;
}

const names = existsSync(RUNS) ? readdirSync(RUNS).filter(name => existsSync(join(RUNS, name, 'run.json'))).sort() : [];
const runs = {};
for (const name of names) {
  const dir = join(RUNS, name);
  const run = readJson(join(dir, 'run.json'));
  const samplesPath = join(dir, 'samples.ndjson');
  const samples = existsSync(samplesPath) ? readSamples(samplesPath) : [];
  const windows = stableWindows(run, samples);
  runs[name] = {
    name: runNameOf(name),
    label: run.label,
    mode: run.mode,
    observer: run.observer,
    snapshot: run.snapshot,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    feed: run.feed,
    feed2: run.feed2,
    home: run.home,
    samples: run.samples,
    errors: run.errors,
    warnings: run.warnings,
    windows,
  };
  // CSV：逐样本逐进程，便于外部复核。
  if (samples.length > 0) {
    const lines = ['sampleAt,tickStartAt,durationMs,type,pid,ppid,privateMiB,workingSetMiB,dedicatedMiB,sharedMiB,totalCommittedMiB,windowVisible,windowForeground'];
    for (const sample of samples) {
      for (const process of sample.processes) {
        lines.push([
          sample.at, sample.tickStartAt ?? '', sample.durationMs ?? '', process.type, process.pid, process.ppid ?? '',
          round(process.privateBytes / MiB, 3), round(process.workingSetBytes / MiB, 3),
          process.gpu ? round(process.gpu.dedicatedUsage / MiB, 3) : '', process.gpu ? round(process.gpu.sharedUsage / MiB, 3) : '',
          process.gpu ? round(process.gpu.totalCommitted / MiB, 3) : '',
          process.windowVisible, process.windowForeground,
        ].join(','));
      }
    }
    writeFileSync(join(OUT_CSV, `${name}.csv`), `${lines.join('\n')}\n`);
  }
}

// A/B 配对：按名字里的 A|B、模式与后缀配对。同名后缀（如 r1）视为一次配对。
const pairs = [];
const byKey = new Map();
for (const run of Object.values(runs)) {
  const match = /^([AB])-([a-z0-9-]+?)-(r\d+)$/.exec(run.name);
  if (!match) continue;
  const [, label, mode, suffix] = match;
  const key = `${mode}-${suffix}`;
  if (!byKey.has(key)) byKey.set(key, {});
  byKey.get(key)[label] = run;
}
for (const [key, group] of [...byKey.entries()].sort()) {
  if (!group.A || !group.B) continue;
  const phases = {};
  for (const phase of Object.keys({ ...group.A.windows, ...group.B.windows })) {
    const a = group.A.windows[phase];
    const b = group.B.windows[phase];
    if (!a || !b) continue;
    phases[phase] = {
      A: { gpuPrivateMiB: a.gpuPrivateMiB, gpuDedicatedMiB: a.gpuDedicatedMiB, gpuSharedMiB: a.gpuSharedMiB, rendererPrivateMiB: a.rendererPrivateMiB, treePrivateMiB: a.treePrivateMiB, gpuPrivateSlopeMiBPerSec: a.gpuPrivateSlopeMiBPerSec },
      B: { gpuPrivateMiB: b.gpuPrivateMiB, gpuDedicatedMiB: b.gpuDedicatedMiB, gpuSharedMiB: b.gpuSharedMiB, rendererPrivateMiB: b.rendererPrivateMiB, treePrivateMiB: b.treePrivateMiB, gpuPrivateSlopeMiBPerSec: b.gpuPrivateSlopeMiBPerSec },
      delta: {
        gpuPrivateMiB: round(b.gpuPrivateMiB.median - a.gpuPrivateMiB.median),
        gpuDedicatedMiB: round(b.gpuDedicatedMiB.median - a.gpuDedicatedMiB.median),
        gpuSharedMiB: round(b.gpuSharedMiB.median - a.gpuSharedMiB.median),
        rendererPrivateMiB: round(b.rendererPrivateMiB.median - a.rendererPrivateMiB.median),
        treePrivateMiB: round(b.treePrivateMiB.median - a.treePrivateMiB.median),
      },
    };
  }
  pairs.push({ key, A: group.A.name, B: group.B.name, phases });
}

const output = {
  schema: 'skylight-gpu-diagnose-summary/1',
  generatedAt: new Date().toISOString(),
  evidenceRoot: ROOT,
  runs,
  pairs,
};
writeFileSync(OUT_JSON, `${JSON.stringify(output, null, 2)}\n`);

// Markdown：只放报告直接使用的表。
const lines = [];
lines.push('# GPU 诊断汇总（自动生成）', '');
lines.push(`生成时间：${output.generatedAt}`, '');
lines.push('## 逐轮稳定窗口', '');
for (const run of Object.values(runs)) {
  lines.push(`### ${run.name}`, '');
  lines.push(`- 版本：${run.snapshot.label} \`${run.snapshot.commit.slice(0, 8)}\`；模式：${run.mode}；观察器：${run.observer}；样本：${run.samples.lines}；错误：${run.errors.length}；警告：${run.warnings.length}`);
  if (run.snapshot.variant) lines.push(`- 变体：${JSON.stringify(run.snapshot.variant.css)}`);
  lines.push('', '| 窗口 | n | GPU 私有 MiB（中位[min,max]） | GPU 专用 MiB | GPU 共享 MiB | renderer 私有 MiB | 整树私有 MiB | GPU 斜率 MiB/s |', '|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const [phase, value] of Object.entries(run.windows)) {
    lines.push(`| ${phase} | ${value.n} | ${value.gpuPrivateMiB.median} [${value.gpuPrivateMiB.min}, ${value.gpuPrivateMiB.max}] | ${value.gpuDedicatedMiB.median} [${value.gpuDedicatedMiB.min}, ${value.gpuDedicatedMiB.max}] | ${value.gpuSharedMiB.median} | ${value.rendererPrivateMiB.median} | ${value.treePrivateMiB.median} | ${value.gpuPrivateSlopeMiBPerSec ?? ''} |`);
  }
  lines.push('');
}
lines.push('## A/B 配对差（B − A）', '');
for (const pair of pairs) {
  lines.push(`### ${pair.key}（${pair.A} vs ${pair.B}）`, '');
  lines.push('| 窗口 | GPU 私有 MiB A→B | ΔGPU 私有 | GPU 专用 MiB A→B | Δ专用 | renderer A→B | Δ整树 |', '|---|---:|---:|---:|---:|---:|---:|');
  for (const [phase, value] of Object.entries(pair.phases)) {
    lines.push(`| ${phase} | ${value.A.gpuPrivateMiB.median} → ${value.B.gpuPrivateMiB.median} | ${value.delta.gpuPrivateMiB} | ${value.A.gpuDedicatedMiB.median} → ${value.B.gpuDedicatedMiB.median} | ${value.delta.gpuDedicatedMiB} | ${value.A.rendererPrivateMiB.median} → ${value.B.rendererPrivateMiB.median} | ${value.delta.treePrivateMiB} |`);
  }
  lines.push('');
}
writeFileSync(OUT_MD, `${lines.join('\n')}\n`);
console.log(JSON.stringify({ runs: Object.keys(runs).length, pairs: pairs.length, outJson: OUT_JSON, outMd: OUT_MD }));
