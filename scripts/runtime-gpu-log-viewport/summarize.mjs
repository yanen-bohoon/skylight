#!/usr/bin/env node
// 日志视口验证汇总：逐轮稳定窗口、配对差、重复性、内容/轨迹一致性、信号判定。
// 只读 run.json / samples.ndjson / scroll.ndjson，不重新测量；不把单次当结论。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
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
const ANALYSIS = CONFIG.logViewport?.analysis ?? {};
const ROOT = resolve(option('evidence', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-log-viewport')));
const RUNS = join(ROOT, 'runs');
const OUT_JSON = join(ROOT, 'summary.json');
const OUT_MD = join(ROOT, 'summary.md');
const OUT_CSV = join(ROOT, 'series');
mkdirSync(OUT_CSV, { recursive: true });

const MiB = 1024 * 1024;
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const readSamples = path => readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; }
});
const round = (value, digits = 2) => value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10 ** digits) / 10 ** digits;
const sum = values => values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);

function stats(values) {
  const finite = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (finite.length === 0) return { n: 0, median: null, min: null, max: null, range: null, last: null };
  const sorted = [...finite].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  return {
    n: finite.length,
    median: round(median),
    min: round(sorted[0]),
    max: round(sorted.at(-1)),
    range: round(sorted.at(-1) - sorted[0]),
    last: round(finite.at(-1)),
  };
}

function percentile(values, p) {
  const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  return finite[Math.max(0, Math.ceil(finite.length * p) - 1)];
}

const TYPES = ['browser', 'gpu-process', 'renderer', 'utility', 'host-node', 'crashpad-handler', 'zygote', 'other'];
function aggregate(sample) {
  const byType = {};
  for (const type of TYPES) byType[type] = { privateBytes: 0, workingSetBytes: 0, dedicatedUsage: 0, sharedUsage: 0, totalCommitted: 0, count: 0 };
  let treePrivate = 0;
  let treeWorkingSet = 0;
  let allGpuDedicated = 0;
  let allGpuShared = 0;
  for (const process of sample.processes) {
    const type = TYPES.includes(process.type) ? process.type : 'other';
    const row = byType[type];
    row.count += 1;
    row.privateBytes += process.privateBytes ?? 0;
    row.workingSetBytes += process.workingSetBytes ?? 0;
    if (process.gpu) {
      row.dedicatedUsage += process.gpu.dedicatedUsage ?? 0;
      row.sharedUsage += process.gpu.sharedUsage ?? 0;
      row.totalCommitted += process.gpu.totalCommitted ?? 0;
      allGpuDedicated += process.gpu.dedicatedUsage ?? 0;
      allGpuShared += process.gpu.sharedUsage ?? 0;
    }
    treePrivate += process.privateBytes ?? 0;
    treeWorkingSet += process.workingSetBytes ?? 0;
  }
  return { at: sample.at, tickStartAt: sample.tickStartAt ?? sample.at, treePrivate, treeWorkingSet, byType, allGpuDedicated, allGpuShared, foregroundPid: sample.foregroundPid, processes: sample.processes };
}

function windowSamples(samples, start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  return samples.filter(sample => {
    const startAt = sample.tickStartAt ?? sample.at;
    return startAt >= start && sample.at <= end;
  });
}

function cpuOfWindow(window) {
  if (window.length < 2) return { n: window.length, wallSec: null, byType: {}, totalSeconds: null, totalPercentOfOneCore: null };
  const first = window[0];
  const last = window.at(-1);
  const wallSec = (last.at - first.at) / 1000;
  const firstByPid = new Map(first.processes.map(process => [process.pid, process.cpuSeconds]));
  const byType = {};
  for (const process of last.processes) {
    const before = firstByPid.get(process.pid);
    if (!Number.isFinite(before) || !Number.isFinite(process.cpuSeconds)) continue;
    const type = TYPES.includes(process.type) ? process.type : 'other';
    const seconds = Math.max(0, process.cpuSeconds - before);
    byType[type] = round((byType[type] ?? 0) + seconds, 3);
  }
  const totalSeconds = round(sum(Object.values(byType)), 3);
  return {
    n: window.length,
    wallSec: round(wallSec, 2),
    byType,
    totalSeconds,
    totalPercentOfOneCore: wallSec > 0 ? round(totalSeconds / wallSec * 100, 1) : null,
  };
}

function slopeOf(window, values) {
  if (window.length < 3) return null;
  const xs = window.map(sample => ((sample.tickStartAt ?? sample.at) - (window[0].tickStartAt ?? window[0].at)) / 1000);
  const meanX = sum(xs) / xs.length;
  const meanY = sum(values) / values.length;
  let numerator = 0;
  let denominator = 0;
  for (let index = 0; index < xs.length; index += 1) {
    numerator += (xs[index] - meanX) * (values[index] - meanY);
    denominator += (xs[index] - meanX) ** 2;
  }
  return denominator === 0 ? null : round(numerator / denominator, 4);
}

function statsOfWindow(window) {
  if (window.length === 0) return null;
  const aggregates = window.map(aggregate);
  const gpu = aggregates.map(row => row.byType['gpu-process']);
  const renderer = aggregates.map(row => row.byType.renderer);
  const browser = aggregates.map(row => row.byType.browser);
  const host = aggregates.map(row => row.byType['host-node']);
  const utility = aggregates.map(row => row.byType.utility);
  const values = {
    gpuPrivateMiB: gpu.map(row => row.privateBytes / MiB),
    gpuWorkingSetMiB: gpu.map(row => row.workingSetBytes / MiB),
    gpuDedicatedMiB: gpu.map(row => row.dedicatedUsage / MiB),
    gpuSharedMiB: gpu.map(row => row.sharedUsage / MiB),
    gpuTotalCommittedMiB: gpu.map(row => row.totalCommitted / MiB),
    allGpuDedicatedMiB: aggregates.map(row => row.allGpuDedicated / MiB),
    allGpuSharedMiB: aggregates.map(row => row.allGpuShared / MiB),
    rendererPrivateMiB: renderer.map(row => row.privateBytes / MiB),
    rendererWorkingSetMiB: renderer.map(row => row.workingSetBytes / MiB),
    browserPrivateMiB: browser.map(row => row.privateBytes / MiB),
    hostPrivateMiB: host.map(row => row.privateBytes / MiB),
    utilityPrivateMiB: utility.map(row => row.privateBytes / MiB),
    treePrivateMiB: aggregates.map(row => row.treePrivate / MiB),
    treeWorkingSetMiB: aggregates.map(row => row.treeWorkingSet / MiB),
  };
  const summary = {
    n: window.length,
    startAt: window[0].tickStartAt ?? window[0].at,
    endAt: window.at(-1).at,
  };
  for (const [key, list] of Object.entries(values)) summary[key] = stats(list);
  summary.gpuPrivateSlopeMiBPerSec = slopeOf(window, values.gpuPrivateMiB);
  summary.cpu = cpuOfWindow(window);
  const last = window.at(-1);
  summary.processes = last.processes.map(process => ({
    pid: process.pid,
    ppid: process.ppid,
    type: process.type,
    privateMiB: round(process.privateBytes / MiB),
    workingSetMiB: round(process.workingSetBytes / MiB),
    dedicatedMiB: process.gpu ? round(process.gpu.dedicatedUsage / MiB) : null,
    sharedMiB: process.gpu ? round(process.gpu.sharedUsage / MiB) : null,
    visible: process.windowVisible,
    foreground: process.windowForeground,
    commandLine: process.commandLine ? String(process.commandLine).slice(0, 400) : '',
  }));
  summary.foregroundPid = last.foregroundPid ?? null;
  summary.shellForeground = last.processes.some(process => process.type === 'browser' && process.windowForeground === true);
  summary.windowVisible = last.processes.some(process => process.type === 'browser' && process.windowVisible === true);
  return summary;
}

function phaseAt(phases, name) {
  return phases.find(phase => phase.name === name) ?? null;
}

function windowsForRun(run, samples) {
  const phases = run.phases ?? [];
  const p = name => phaseAt(phases, name)?.at;
  const add = (name, start, end) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    const rows = windowSamples(samples, start, end);
    if (rows.length > 0) windows[name] = statsOfWindow(rows);
    else windows[name] = null;
  };
  const windows = {};
  const idleStart = p('idle-start');
  const idleEnd = p('idle-end');
  if (Number.isFinite(idleStart) && Number.isFinite(idleEnd)) add('idle', idleStart + Math.min(3000, (idleEnd - idleStart) * 0.4), idleEnd);
  const emptyStart = p('empty-log-start');
  const emptyEnd = p('empty-log-end');
  if (Number.isFinite(emptyStart) && Number.isFinite(emptyEnd)) add('empty-log', emptyStart + 1000, emptyEnd);
  const feedStart = p('feed-settle-start');
  const feedEnd = p('feed-settle-end');
  if (Number.isFinite(feedStart) && Number.isFinite(feedEnd)) add('feed-settle', feedStart + 1000, feedEnd);
  add('top', p('top-measure-start'), p('top-measure-end'));
  add('bottom', p('scroll-measure-start'), p('scroll-measure-end'));
  return windows;
}

function stateOf(states, name) {
  const state = states?.[name] ?? null;
  if (state === null) return null;
  return {
    scrollTop: state.scrollTop,
    clientHeight: state.clientHeight,
    scrollHeight: state.scrollHeight,
    lineCountExpected: state.lineCountExpected,
    lineCountObserved: state.lineCountObserved,
    hintAbove: state.hintAbove,
    hintBelow: state.hintBelow,
    rowHeight: state.rowHeight,
    paintedStart: state.paintedStart,
    paintedEnd: state.paintedEnd,
    paintedCount: state.paintedCount,
    contiguous: state.contiguous,
    visibleStart: state.visibleStart,
    visibleEnd: state.visibleEnd,
    visibleCount: state.visibleCount,
    visibleRows: state.visibleRows,
    firstRowText: state.firstRowText,
    lastRowText: state.lastRowText,
    font: state.font,
    fontSize: state.fontSize,
    lineHeight: state.lineHeight,
    fontFamily: state.fontFamily,
    logFont: state.logFont,
    logFontSize: state.logFontSize,
    logLineHeight: state.logLineHeight,
    rect: state.rect,
    clientWidth: state.clientWidth,
    columns: state.columns,
    lineHeightAttr: state.lineHeightAttr,
    following: state.following,
    visibleTextSha256: state.visibleTextSha256,
  };
}

const orderPath = join(ROOT, 'run-order.json');
const order = existsSync(orderPath) ? readJson(orderPath) : null;
const orderRuns = Array.isArray(order?.runs) ? order.runs : [];
const runNames = orderRuns.length > 0
  ? orderRuns.map(entry => entry.runName)
  : (existsSync(RUNS) ? readdirSync(RUNS).filter(name => existsSync(join(RUNS, name, 'run.json'))).sort() : []);
const orderByName = new Map(orderRuns.map(entry => [entry.runName, entry]));

const runs = {};
const missingRuns = [];
for (const name of runNames) {
  const dir = join(RUNS, name);
  const runPath = join(dir, 'run.json');
  if (!existsSync(runPath)) { missingRuns.push(name); continue; }
  const run = readJson(runPath);
  const samples = existsSync(join(dir, 'samples.ndjson')) ? readSamples(join(dir, 'samples.ndjson')) : [];
  const states = existsSync(join(dir, 'log-states.json')) ? readJson(join(dir, 'log-states.json')).states : run.states;
  const windows = windowsForRun(run, samples);
  const phasesSorted = [...(run.phases ?? [])].sort((a, b) => a.at - b.at);
  const phaseOf = at => [...phasesSorted].reverse().find(phase => phase.at <= at)?.name ?? null;
  const idleStart = phaseAt(run.phases ?? [], 'idle-start')?.at ?? null;
  const scrollMeasureEnd = phaseAt(run.phases ?? [], 'scroll-measure-end')?.at ?? Number.POSITIVE_INFINITY;
  const gpuSeries = samples.map(sample => {
    const aggregateRow = aggregate(sample);
    const gpu = aggregateRow.byType['gpu-process'];
    return {
      at: sample.tickStartAt ?? sample.at,
      gpuPrivateMiB: gpu.privateBytes / MiB,
      gpuDedicatedMiB: gpu.dedicatedUsage / MiB,
      gpuProcessCount: gpu.count,
    };
  });
  const gpuJumps = [];
  for (let index = 1; index < gpuSeries.length; index += 1) {
    const previous = gpuSeries[index - 1];
    const current = gpuSeries[index];
    if (idleStart !== null && previous.at < idleStart) continue;
    if (current.at > scrollMeasureEnd) continue;
    if (current.gpuProcessCount === 0) continue;
    const delta = current.gpuPrivateMiB - previous.gpuPrivateMiB;
    if (Math.abs(delta) < 15) continue;
    gpuJumps.push({
      at: current.at,
      phase: phaseOf(current.at),
      fromMiB: round(previous.gpuPrivateMiB, 1),
      toMiB: round(current.gpuPrivateMiB, 1),
      deltaMiB: round(delta, 1),
      processCountChanged: current.gpuProcessCount !== previous.gpuProcessCount,
    });
  }
  const screenshots = {};
  for (const shot of run.screenshots ?? []) screenshots[shot.name] = { sha256: shot.sha256, bytes: shot.bytes, png: shot.png, path: shot.path };
  const increments = {};
  const pair = (from, to) => {
    const a = windows[from];
    const b = windows[to];
    if (a === null || b === null || a === undefined || b === undefined) return null;
    const out = {};
    for (const key of ['gpuPrivateMiB', 'gpuDedicatedMiB', 'gpuSharedMiB', 'rendererPrivateMiB', 'browserPrivateMiB', 'hostPrivateMiB', 'treePrivateMiB', 'treeWorkingSetMiB']) {
      out[key] = a[key]?.median !== null && b[key]?.median !== null ? round(b[key].median - a[key].median) : null;
    }
    return out;
  };
  increments.idleToEmpty = pair('idle', 'empty-log');
  increments.idleToFeed = pair('idle', 'feed-settle');
  increments.idleToTop = pair('idle', 'top');
  increments.idleToBottom = pair('idle', 'bottom');
  increments.feedToTop = pair('feed-settle', 'top');
  increments.topToBottom = pair('top', 'bottom');
  runs[name] = {
    name,
    condition: run.condition,
    overscan: run.overscan,
    content: run.content,
    label: run.label,
    cycle: orderByName.get(name)?.cycle ?? null,
    position: orderByName.get(name)?.position ?? null,
    exitCode: orderByName.get(name)?.exitCode ?? null,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    feed: run.feed,
    snapshot: run.snapshot,
    validation: run.validation,
    errors: run.errors,
    warnings: run.warnings,
    increments,
    gpuJumps,
    gpuJumpTotalMiB: round(gpuJumps.filter(jump => jump.deltaMiB > 0).reduce((total, jump) => total + jump.deltaMiB, 0), 1),
    states: {
      emptyLog: stateOf(states, 'emptyLog'),
      feedUiReady: stateOf(states, 'feedUiReady'),
      feedSettled: stateOf(states, 'feedSettled'),
      topSettled: stateOf(states, 'topSettled'),
      topMeasured: stateOf(states, 'topMeasured'),
      bottomSettled: stateOf(states, 'bottomSettled'),
      bottomMeasured: stateOf(states, 'bottomMeasured'),
      bottomBeforeScreenshot: stateOf(states, 'bottomBeforeScreenshot'),
      topAfterScreenshot: stateOf(states, 'topAfterScreenshot'),
    },
    scroll: run.scroll,
    scrollTrajectory: run.scrollTrajectory,
    probe: run.probe,
    screenshots,
    windows,
    samples: { lines: run.samples?.lines ?? samples.length, sha256: run.samples?.sha256 ?? null, bytes: run.samples?.bytes ?? null },
  };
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

// 条件×循环索引
const byCondition = {};
for (const run of Object.values(runs)) {
  if (run.cycle === null) continue;
  if (byCondition[run.condition] === undefined) byCondition[run.condition] = {};
  byCondition[run.condition][run.cycle] = run;
}
const conditionNames = Object.keys(CONFIG.logViewport?.matrix?.conditions ?? {});

function valuesFor(condition, getter) {
  const rows = byCondition[condition] ?? {};
  return [1, 2, 3].map(cycle => {
    const run = rows[cycle];
    return run === undefined ? null : getter(run);
  });
}

function compareMetric({ metric, unit = 'MiB', resolution, getter, baseline = 'base-ov8', variants, integer = false }) {
  const baseValues = valuesFor(baseline, getter);
  const baseFinite = baseValues.filter(Number.isFinite);
  const baseStats = stats(baseFinite);
  if (baseFinite.length === 0) return { metric, unit, baseline, base: baseStats, variants: {}, error: 'no baseline values' };
  const output = { metric, unit, baseline, base: baseStats, variants: {} };
  for (const condition of variants) {
    const variantValues = valuesFor(condition, getter);
    const deltas = [1, 2, 3].map(cycle => {
      const a = baseValues[cycle - 1];
      const b = variantValues[cycle - 1];
      return Number.isFinite(a) && Number.isFinite(b) ? round(b - a) : null;
    });
    const finiteDeltas = deltas.filter(Number.isFinite);
    const variantFinite = variantValues.filter(Number.isFinite);
    const variantStats = stats(variantFinite);
    const directionConsistent = finiteDeltas.length >= 3 && finiteDeltas.every(value => value > 0) || finiteDeltas.length >= 3 && finiteDeltas.every(value => value < 0);
    const separated = baseFinite.length > 0 && variantFinite.length > 0
      && (Math.min(...variantFinite) > Math.max(...baseFinite) || Math.max(...variantFinite) < Math.min(...baseFinite));
    const magnitude = variantStats.median !== null && baseStats.median !== null ? round(variantStats.median - baseStats.median) : null;
    const noise = Math.max(resolution ?? 0, baseStats.range ?? 0, variantStats.range ?? 0);
    const exceeds = magnitude !== null && (integer ? Math.abs(magnitude) >= Math.max(1, resolution ?? 1) : Math.abs(magnitude) > noise);
    output.variants[condition] = {
      values: variantValues,
      stats: variantStats,
      deltas,
      directionConsistent,
      separated,
      magnitude,
      resolution: round(noise),
      exceedsResolution: exceeds,
      signal: directionConsistent && separated && exceeds,
    };
  }
  return output;
}

const bottom = run => run?.windows?.bottom ?? null;
const bottomMetric = key => run => {
  const value = bottom(run)?.[key];
  return value?.median ?? null;
};
const top = run => run?.windows?.top ?? null;
const topMetric = key => run => {
  const value = top(run)?.[key];
  return value?.median ?? null;
};
const scrollMetric = key => run => run?.scroll?.[key] ?? null;

const overscanVariants = ['ov0', 'ov128'];
const glyphVariants = ['repeat'];
const overscanComparisons = [
  compareMetric({ metric: 'gpuPrivateMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: bottomMetric('gpuPrivateMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'gpuDedicatedMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: bottomMetric('gpuDedicatedMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'gpuSharedMiB', resolution: 4, getter: bottomMetric('gpuSharedMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'gpuWorkingSetMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: bottomMetric('gpuWorkingSetMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'rendererPrivateMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: bottomMetric('rendererPrivateMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'browserPrivateMiB', resolution: 4, getter: bottomMetric('browserPrivateMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'hostPrivateMiB', resolution: 4, getter: bottomMetric('hostPrivateMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'treePrivateMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: bottomMetric('treePrivateMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'treeWorkingSetMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: bottomMetric('treeWorkingSetMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'gpuPrivateSlopeMiBPerSec', unit: 'MiB/s', resolution: 0.05, getter: bottomMetric('gpuPrivateSlopeMiBPerSec'), variants: overscanVariants }),
  compareMetric({ metric: 'cpuPercentOfOneCore', unit: '% one core', resolution: 5, getter: run => run?.windows?.bottom?.cpu?.totalPercentOfOneCore ?? null, variants: overscanVariants }),
  compareMetric({ metric: 'frameP50Ms', unit: 'ms', resolution: ANALYSIS.frameP95ResolutionMs ?? 2, getter: run => run?.scroll?.frameIntervalMs?.p50 ?? null, variants: overscanVariants }),
  compareMetric({ metric: 'frameP95Ms', unit: 'ms', resolution: ANALYSIS.frameP95ResolutionMs ?? 2, getter: run => run?.scroll?.frameIntervalMs?.p95 ?? null, variants: overscanVariants }),
  compareMetric({ metric: 'frameMaxMs', unit: 'ms', resolution: 5, getter: run => run?.scroll?.frameIntervalMs?.max ?? null, variants: overscanVariants }),
  compareMetric({ metric: 'blankFrames', unit: 'frames', resolution: ANALYSIS.blankFrameResolution ?? 1, getter: scrollMetric('blankFrames'), variants: overscanVariants, integer: true }),
  compareMetric({ metric: 'missingFrames', unit: 'frames', resolution: ANALYSIS.blankFrameResolution ?? 1, getter: scrollMetric('missingFrames'), variants: overscanVariants, integer: true }),
  compareMetric({ metric: 'gapFrames', unit: 'frames', resolution: ANALYSIS.blankFrameResolution ?? 1, getter: scrollMetric('gapFrames'), variants: overscanVariants, integer: true }),
];
const glyphComparisons = [
  compareMetric({ metric: 'gpuPrivateMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: bottomMetric('gpuPrivateMiB'), variants: glyphVariants }),
  compareMetric({ metric: 'gpuDedicatedMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: bottomMetric('gpuDedicatedMiB'), variants: glyphVariants }),
  compareMetric({ metric: 'gpuSharedMiB', resolution: 4, getter: bottomMetric('gpuSharedMiB'), variants: glyphVariants }),
  compareMetric({ metric: 'rendererPrivateMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: bottomMetric('rendererPrivateMiB'), variants: glyphVariants }),
  compareMetric({ metric: 'treePrivateMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: bottomMetric('treePrivateMiB'), variants: glyphVariants }),
  compareMetric({ metric: 'frameP95Ms', unit: 'ms', resolution: ANALYSIS.frameP95ResolutionMs ?? 2, getter: run => run?.scroll?.frameIntervalMs?.p95 ?? null, variants: glyphVariants }),
  compareMetric({ metric: 'blankFrames', unit: 'frames', resolution: ANALYSIS.blankFrameResolution ?? 1, getter: scrollMetric('blankFrames'), variants: glyphVariants, integer: true }),
  compareMetric({ metric: 'missingFrames', unit: 'frames', resolution: ANALYSIS.blankFrameResolution ?? 1, getter: scrollMetric('missingFrames'), variants: glyphVariants, integer: true }),
];
const overscanTopComparisons = [
  compareMetric({ metric: 'gpuPrivateMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: topMetric('gpuPrivateMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'gpuDedicatedMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: topMetric('gpuDedicatedMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'gpuSharedMiB', resolution: 4, getter: topMetric('gpuSharedMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'rendererPrivateMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: topMetric('rendererPrivateMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'treePrivateMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: topMetric('treePrivateMiB'), variants: overscanVariants }),
  compareMetric({ metric: 'treeWorkingSetMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: topMetric('treeWorkingSetMiB'), variants: overscanVariants }),
];
const glyphTopComparisons = [
  compareMetric({ metric: 'gpuPrivateMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: topMetric('gpuPrivateMiB'), variants: glyphVariants }),
  compareMetric({ metric: 'gpuDedicatedMiB', resolution: ANALYSIS.gpuResolutionMiB ?? 8, getter: topMetric('gpuDedicatedMiB'), variants: glyphVariants }),
  compareMetric({ metric: 'rendererPrivateMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: topMetric('rendererPrivateMiB'), variants: glyphVariants }),
  compareMetric({ metric: 'treePrivateMiB', resolution: ANALYSIS.treeResolutionMiB ?? 8, getter: topMetric('treePrivateMiB'), variants: glyphVariants }),
];

function signalList(comparisons, scope) {
  const rows = [];
  for (const comparison of comparisons) {
    for (const [condition, value] of Object.entries(comparison.variants)) {
      if (value.signal === true) rows.push({ scope, metric: comparison.metric, unit: comparison.unit, condition, magnitude: value.magnitude, resolution: value.resolution, deltas: value.deltas });
    }
  }
  return rows;
}

// 内容/几何一致性：同一 varied 内容的 base/ov0/ov128 在每个循环、每个停稳状态必须逐字节同可见文本；
// overscan 只应改变 painted 区间。repeat 与 base 同 overscan，painted 区间应一致但文本不同。
function contentChecks() {
  const rows = [];
  for (let cycle = 1; cycle <= 3; cycle += 1) {
    for (const state of ['topMeasured', 'bottomMeasured']) {
      const base = byCondition['base-ov8']?.[cycle];
      const ov0 = byCondition.ov0?.[cycle];
      const ov128 = byCondition.ov128?.[cycle];
      const repeat = byCondition.repeat?.[cycle];
      if (!base || !ov0 || !ov128) continue;
      const b = base.states[state];
      const a = ov0.states[state];
      const c = ov128.states[state];
      rows.push({
        cycle, state,
        visibleTextEqualBaseOv0: b?.visibleTextSha256 === a?.visibleTextSha256,
        visibleTextEqualBaseOv128: b?.visibleTextSha256 === c?.visibleTextSha256,
        fontEqual: b?.fontFamily === a?.fontFamily && b?.fontFamily === c?.fontFamily
          && b?.fontSize === a?.fontSize && b?.fontSize === c?.fontSize
          && b?.lineHeight === a?.lineHeight && b?.lineHeight === c?.lineHeight
          && b?.logFontSize === a?.logFontSize && b?.logFontSize === c?.logFontSize
          && b?.logLineHeight === a?.logLineHeight && b?.logLineHeight === c?.logLineHeight,
        rectEqual: JSON.stringify(b?.rect) === JSON.stringify(a?.rect) && JSON.stringify(b?.rect) === JSON.stringify(c?.rect),
        columnsEqual: b?.columns === a?.columns && b?.columns === c?.columns,
        rowHeightEqual: b?.rowHeight === a?.rowHeight && b?.rowHeight === c?.rowHeight,
        painted: {
          base: { start: b?.paintedStart, end: b?.paintedEnd, count: b?.paintedCount },
          ov0: { start: a?.paintedStart, end: a?.paintedEnd, count: a?.paintedCount },
          ov128: { start: c?.paintedStart, end: c?.paintedEnd, count: c?.paintedCount },
        },
        repeat: repeat === undefined ? null : {
          visibleTextDiffers: repeat.states[state]?.visibleTextSha256 !== b?.visibleTextSha256,
          fontEqual: repeat.states[state]?.fontFamily === b?.fontFamily
            && repeat.states[state]?.fontSize === b?.fontSize
            && repeat.states[state]?.lineHeight === b?.lineHeight,
          rectEqual: JSON.stringify(repeat.states[state]?.rect) === JSON.stringify(b?.rect),
          columnsEqual: repeat.states[state]?.columns === b?.columns,
          rowHeightEqual: repeat.states[state]?.rowHeight === b?.rowHeight,
          paintedStart: repeat.states[state]?.paintedStart,
          paintedEnd: repeat.states[state]?.paintedEnd,
          paintedCount: repeat.states[state]?.paintedCount,
        },
      });
    }
  }
  return rows;
}

function trajectoryChecks() {
  const values = Object.values(runs);
  const targets = [...new Set(values.map(run => run.scroll?.stepTargetSha256).filter(Boolean))];
  const actuals = [...new Set(values.map(run => run.scroll?.stepActualSha256).filter(Boolean))];
  const scrollTops = [...new Set(values.map(run => run.scroll?.frameScrollTopSha256).filter(Boolean))];
  const steps = [...new Set(values.map(run => run.scroll?.steps).filter(Number.isFinite))];
  const maxes = [...new Set(values.map(run => run.scrollTrajectory?.max).filter(Number.isFinite))];
  const targetEnds = [...new Set(values.map(run => run.scroll?.targetEnd).filter(Number.isFinite))];
  return {
    runs: values.length,
    stepTargetUnique: targets.length,
    stepActualUnique: actuals.length,
    frameScrollTopUnique: scrollTops.length,
    steps,
    maxes,
    targetEnds,
    equalTargets: targets.length === 1,
    equalActuals: actuals.length === 1,
    equalFrameScrollTops: scrollTops.length === 1,
    values: { stepTargetSha256: targets, stepActualSha256: actuals, frameScrollTopSha256: scrollTops },
  };
}

function screenshotChecks() {
  const rows = [];
  for (let cycle = 1; cycle <= 3; cycle += 1) {
    for (const state of ['top', 'bottom']) {
      const base = byCondition['base-ov8']?.[cycle];
      const ov0 = byCondition.ov0?.[cycle];
      const ov128 = byCondition.ov128?.[cycle];
      const repeat = byCondition.repeat?.[cycle];
      if (!base || !ov0 || !ov128) continue;
      const shots = [base.screenshots[state], ov0.screenshots[state], ov128.screenshots[state]].filter(Boolean);
      rows.push({
        cycle, state,
        base: base.screenshots[state]?.sha256 ?? null,
        ov0: ov0.screenshots[state]?.sha256 ?? null,
        ov128: ov128.screenshots[state]?.sha256 ?? null,
        repeat: repeat?.screenshots?.[state]?.sha256 ?? null,
        present: shots.length === 3,
        dimensionsEqual: shots.length === 3 && shots.every(shot => shot.png?.width === 1280 && shot.png?.height === 820),
        equalVaried: base.screenshots[state]?.sha256 === ov0.screenshots[state]?.sha256 && base.screenshots[state]?.sha256 === ov128.screenshots[state]?.sha256,
        repeatDiffers: repeat === undefined ? null : repeat.screenshots[state]?.sha256 !== base.screenshots[state]?.sha256,
      });
    }
  }
  return rows;
}

const content = contentChecks();
const trajectory = trajectoryChecks();
const screenshots = screenshotChecks();
const overscanSignals = [...signalList(overscanComparisons, 'bottom'), ...signalList(overscanTopComparisons, 'top')];
const glyphSignals = [...signalList(glyphComparisons, 'bottom'), ...signalList(glyphTopComparisons, 'top')];

const contentValid = content.every(row => row.visibleTextEqualBaseOv0 === true && row.visibleTextEqualBaseOv128 === true
  && row.fontEqual === true && row.rectEqual === true && row.columnsEqual === true && row.rowHeightEqual === true);
const repeatValid = content.every(row => row.repeat === null || row.repeat.visibleTextDiffers === true);
const trajectoryValid = trajectory.equalTargets === true && trajectory.equalActuals === true
  && trajectory.steps.length === 1 && trajectory.maxes.length === 1 && trajectory.targetEnds.length === 1;
const validationValid = Object.values(runs).every(run => run.validation?.ok === true && run.errors.length === 0);
const screenshotsPresent = screenshots.every(row => row.present === true && row.dimensionsEqual === true);
const screenshotByteEqual = screenshots.every(row => row.equalVaried === true);
const dataValid = contentValid && repeatValid && trajectoryValid && validationValid && screenshotsPresent && missingRuns.length === 0;

const summary = {
  schema: 'skylight-gpu-log-viewport-summary/1',
  generatedAt: new Date().toISOString(),
  evidenceRoot: '<evidence>',
  config: { path: CONFIG_PATH, sha256: sha256(readFileSync(CONFIG_PATH)), analysis: ANALYSIS },
  order: order === null ? null : {
    startedAt: order.startedAt,
    finishedAt: order.finishedAt,
    planned: order.planned?.length ?? null,
    actual: order.runs?.length ?? null,
    failures: order.failures ?? null,
    entries: order.runs ?? [],
  },
  runs,
  missingRuns,
  dataValid,
  checks: {
    validationValid,
    contentValid,
    repeatValid,
    trajectoryValid,
    screenshotsPresent,
    screenshotByteEqual,
    missingRuns: missingRuns.length,
  },
  content,
  trajectory,
  screenshots,
  comparisons: {
    overscan: overscanComparisons,
    glyph: glyphComparisons,
    overscanTop: overscanTopComparisons,
    glyphTop: glyphTopComparisons,
  },
  signals: {
    overscan: overscanSignals,
    glyph: glyphSignals,
    overscanSignal: overscanSignals.length > 0,
    glyphSignal: glyphSignals.length > 0,
  },
  decision: {
    overscan: overscanSignals.length > 0 ? 'repeatable-signal-detected' : 'no-repeatable-signal',
    glyph: glyphSignals.length > 0 ? 'repeatable-signal-detected' : 'no-repeatable-signal',
    overall: dataValid ? (overscanSignals.length > 0 || glyphSignals.length > 0 ? 'signal-requires-followup' : 'stop-no-repeatable-gain') : 'data-invalid-before-conclusion',
  },
};
writeFileSync(OUT_JSON, `${JSON.stringify(summary, null, 2)}\n`);

const md = [];
const fmt = value => value === null || value === undefined ? '—' : value;
const range = stat => stat === null || stat === undefined ? '—' : `${fmt(stat.median)} [${fmt(stat.min)}, ${fmt(stat.max)}]`;
md.push('# 日志视口 GPU 光栅成本验证汇总（自动生成）', '');
md.push(`生成时间：${summary.generatedAt}`, '');
md.push('## 数据有效性', '');
md.push(`- 计划/实际：${summary.order?.planned ?? '—'} / ${summary.order?.actual ?? '—'}；缺失轮：${missingRuns.length}；数据有效：**${dataValid}**`);
md.push(`- 逐轮 validation：${validationValid}；内容一致：${contentValid}；字形内容生效：${repeatValid}；滚动轨迹一致：${trajectoryValid}；截图存在且 1280×820：${screenshotsPresent}；截图逐字节相等（仅信息）：${screenshotByteEqual}`);
md.push('');
md.push('## 逐轮滚动停稳（bottom 窗口）', '');
md.push('| 轮 | 条件 | cycle | GPU 私有 MiB | GPU 专用 MiB | GPU 共享 MiB | renderer 私有 MiB | 整树私有 MiB | 帧 p95 ms | 空白帧 | 丢行帧 |');
md.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const run of Object.values(runs).sort((a, b) => `${a.cycle}-${a.name}`.localeCompare(`${b.cycle}-${b.name}`))) {
  const w = run.windows.bottom;
  md.push(`| ${run.name} | ${run.condition} | ${run.cycle ?? '—'} | ${w ? range(w.gpuPrivateMiB) : '—'} | ${w ? range(w.gpuDedicatedMiB) : '—'} | ${w ? range(w.gpuSharedMiB) : '—'} | ${w ? range(w.rendererPrivateMiB) : '—'} | ${w ? range(w.treePrivateMiB) : '—'} | ${run.scroll?.frameIntervalMs?.p95 ?? '—'} | ${run.scroll?.blankFrames ?? '—'} | ${run.scroll?.missingFrames ?? '—'} |`);
}
md.push('');
md.push('## GPU 私有提交的离散跳变（单 tick |Δ| ≥ 15 MiB，idle-start 之后）', '');
md.push('用于识别与 overscan 无关的档位跳变；跳变可能发生在空闲、重置到顶部或滚动阶段。');
md.push('');
md.push('| 轮 | 条件 | 正跳变合计 MiB | 跳变（阶段: from→to Δ） |');
md.push('|---|---|---:|---|');
for (const run of Object.values(runs)) {
  md.push(`| ${run.name} | ${run.condition} | ${run.gpuJumpTotalMiB} | ${run.gpuJumps.map(jump => `${jump.phase}: ${jump.fromMiB}→${jump.toMiB} (${jump.deltaMiB})${jump.processCountChanged ? ' [GPU 进程数变化]' : ''}`).join('; ') || '—'} |`);
}
md.push('');
md.push('## 预渲染行数（overscan）配对差', '');
md.push('每格为“variant − base-ov8”的 3 个循环配对差；signal 要求方向一致、范围不重叠、幅度超过分辨率。');
md.push('');
md.push('| 指标 | base-ov8 中位[min,max] | ov0 配对差（r1/r2/r3） | ov0 信号 | ov128 配对差（r1/r2/r3） | ov128 信号 |');
md.push('|---|---:|---|---:|---|---:|');
for (const comparison of overscanComparisons) {
  const ov0 = comparison.variants.ov0 ?? {};
  const ov128 = comparison.variants.ov128 ?? {};
  md.push(`| ${comparison.metric} (${comparison.unit}) | ${range(comparison.base)} | ${(ov0.deltas ?? []).map(fmt).join(' / ')} | ${ov0.signal === true ? '**是**' : '否'} | ${(ov128.deltas ?? []).map(fmt).join(' / ')} | ${ov128.signal === true ? '**是**' : '否'} |`);
}
md.push('');
md.push('## 顶部停稳（top 窗口）的 overscan 配对差', '');
md.push('| 指标 | base-ov8 中位[min,max] | ov0 配对差（r1/r2/r3） | ov0 信号 | ov128 配对差（r1/r2/r3） | ov128 信号 |');
md.push('|---|---:|---|---:|---|---:|');
for (const comparison of overscanTopComparisons) {
  const ov0 = comparison.variants.ov0 ?? {};
  const ov128 = comparison.variants.ov128 ?? {};
  md.push(`| ${comparison.metric} (${comparison.unit}) | ${range(comparison.base)} | ${(ov0.deltas ?? []).map(fmt).join(' / ')} | ${ov0.signal === true ? '**是**' : '否'} | ${(ov128.deltas ?? []).map(fmt).join(' / ')} | ${ov128.signal === true ? '**是**' : '否'} |`);
}
md.push('');
md.push('## 字形对照（repeat − base-ov8，同 overscan 8）', '');
md.push('| 指标 | base 中位[min,max] | repeat 配对差（r1/r2/r3） | repeat 信号 |');
md.push('|---|---:|---|---:|');
for (const comparison of glyphComparisons) {
  const repeat = comparison.variants.repeat ?? {};
  md.push(`| ${comparison.metric} (${comparison.unit}) | ${range(comparison.base)} | ${(repeat.deltas ?? []).map(fmt).join(' / ')} | ${repeat.signal === true ? '**是**' : '否'} |`);
}
md.push('');
md.push('## 内容/几何一致性', '');
md.push('| cycle | 状态 | varied 三档可见文本同 SHA | 字体/矩形/列/行高同 | base painted | ov0 painted | ov128 painted | repeat 文本不同 | repeat painted |');
md.push('|---:|---|---|---|---|---|---|---|---|');
for (const row of content) {
  md.push(`| ${row.cycle} | ${row.state} | ${row.visibleTextEqualBaseOv0 && row.visibleTextEqualBaseOv128} | ${row.fontEqual && row.rectEqual && row.columnsEqual && row.rowHeightEqual} | ${row.painted.base.start}–${row.painted.base.end} (${row.painted.base.count}) | ${row.painted.ov0.start}–${row.painted.ov0.end} (${row.painted.ov0.count}) | ${row.painted.ov128.start}–${row.painted.ov128.end} (${row.painted.ov128.count}) | ${row.repeat ? row.repeat.visibleTextDiffers : '—'} | ${row.repeat ? `${row.repeat.paintedStart}–${row.repeat.paintedEnd} (${row.repeat.paintedCount})` : '—'} |`);
}
md.push('');
md.push('## 滚动轨迹一致性', '');
md.push(`- 轮数：${trajectory.runs}；目标序列唯一：${trajectory.stepTargetUnique}；实际序列唯一：${trajectory.stepActualUnique}；逐帧 scrollTop 唯一：${trajectory.frameScrollTopUnique}`);
md.push(`- steps：${trajectory.steps.join(', ')}；max：${trajectory.maxes.join(', ')}；targetEnd：${trajectory.targetEnds.join(', ')}`);
md.push(`- 结论：${trajectoryValid ? '基线与各变体轨迹逐值一致' : '轨迹存在差异，需检查'}`);
md.push('');
md.push('## 截图（补充证据，不作字节相等门槛）', '');
md.push('可见内容一致性的主判据是 `visibleTextSha256`（内容表）；截图字节不同可能来自滚动条/提示条/焦点等非日志内容，需用像素级 diff 定位，不能据此判内容不一致。');
md.push('');
md.push('| cycle | 状态 | base | ov0 | ov128 | 1280×820 | 三档同 SHA（仅信息） | repeat 不同 |');
md.push('|---:|---|---|---|---|---|---|---|');
for (const row of screenshots) {
  md.push(`| ${row.cycle} | ${row.state} | ${String(row.base).slice(0, 12)} | ${String(row.ov0).slice(0, 12)} | ${String(row.ov128).slice(0, 12)} | ${row.dimensionsEqual} | ${row.equalVaried} | ${row.repeatDiffers} |`);
}
md.push('');
md.push('## 信号与判定', '');
md.push(`- overscan 可重复信号：**${summary.signals.overscanSignal}**`);
for (const signal of overscanSignals) md.push(`  - [${signal.scope}] ${signal.metric}: ${signal.condition} 幅度 ${signal.magnitude} ${signal.unit}，分辨率 ${signal.resolution}，配对差 ${signal.deltas.join('/')}`);
md.push(`- 字形对照可重复信号：**${summary.signals.glyphSignal}**`);
for (const signal of glyphSignals) md.push(`  - [${signal.scope}] ${signal.metric}: ${signal.condition} 幅度 ${signal.magnitude} ${signal.unit}，分辨率 ${signal.resolution}，配对差 ${signal.deltas.join('/')}`);
md.push(`- 总结论：**${summary.decision.overall}**`);
md.push('');
md.push('> 自动汇总只陈述数值与门槛；是否建议停止微调/下一步查图集瓦片，以正式报告为准。');
writeFileSync(OUT_MD, `${md.join('\n')}\n`);

console.log(JSON.stringify({
  runs: Object.keys(runs).length,
  missing: missingRuns.length,
  dataValid,
  overscanSignal: summary.signals.overscanSignal,
  glyphSignal: summary.signals.glyphSignal,
  decision: summary.decision.overall,
  outJson: OUT_JSON,
  outMd: OUT_MD,
}));
