#!/usr/bin/env node
// 离线汇总与 A/B 对照：只读 run-order.json 与逐轮 round.json，不重新跑测量。
// 输出 summary.json（分组中位数/范围/样本数）、compare.json（配对差、变化率、噪声判定）
// 与 compare.md（简明中文表）。
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}
const evidence = resolve(option('evidence'));
const order = JSON.parse(readFileSync(join(evidence, 'run-order.json'), 'utf8'));
const rounds = (order.validRounds ?? []).map(entry => ({
  entry,
  round: JSON.parse(readFileSync(join(evidence, entry.dir, 'round.json'), 'utf8')),
}));
const byLabel = { A: [], B: [] };
for (const row of rounds) byLabel[row.entry.label].push(row);

function stats(values) {
  const finite = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (finite.length === 0) return { n: 0, median: null, min: null, max: null, range: null, values: [] };
  const sorted = [...finite].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  return { n: finite.length, median, min: sorted[0], max: sorted.at(-1), range: sorted.at(-1) - sorted[0], values: finite };
}
const value = (row, extractor) => {
  try {
    const result = extractor(row.round);
    return typeof result === 'number' && Number.isFinite(result) ? result : null;
  } catch { return null; }
};
function memoryAt(round, phase) {
  const sample = round.samples?.find(row => row.phase === phase);
  if (sample === undefined) return { runtimeMiB: null, treeMiB: null, processCount: 0 };
  const runtime = sample.processes?.find(process => process.Id === round.host?.pid);
  const memories = (sample.processes ?? []).map(process => process.PrivateMemorySize64).filter(value => typeof value === 'number' && Number.isFinite(value));
  return {
    runtimeMiB: typeof runtime?.PrivateMemorySize64 === 'number' ? runtime.PrivateMemorySize64 / 1048576 : null,
    treeMiB: memories.length === 0 ? null : memories.reduce((total, bytes) => total + bytes, 0) / 1048576,
    processCount: sample.processes?.length ?? 0,
  };
}
function cpuBetween(round, startPhase, endPhase) {
  const start = round.samples?.find(row => row.phase === startPhase);
  const end = round.samples?.find(row => row.phase === endPhase);
  if (start === undefined || end === undefined) return { runtimePercent: null, treePercent: null, seconds: null };
  const seconds = (end.at - start.at) / 1000;
  if (!(seconds > 0)) return { runtimePercent: null, treePercent: null, seconds };
  const runtimeStart = start.processes?.find(process => process.Id === round.host?.pid)?.CPU;
  const runtimeEnd = end.processes?.find(process => process.Id === round.host?.pid)?.CPU;
  const sum = sample => {
    const values = (sample.processes ?? []).map(process => process.CPU);
    return values.length > 0 && values.every(value => typeof value === 'number' && Number.isFinite(value))
      ? values.reduce((total, value) => total + value, 0)
      : null;
  };
  const treeStart = sum(start);
  const treeEnd = sum(end);
  return {
    runtimePercent: typeof runtimeStart === 'number' && typeof runtimeEnd === 'number' ? ((runtimeEnd - runtimeStart) / seconds) * 100 : null,
    treePercent: treeStart !== null && treeEnd !== null ? ((treeEnd - treeStart) / seconds) * 100 : null,
    seconds,
  };
}
const scenarioNames = rounds[0]?.round?.scenarios?.map(scenario => scenario.name)
  ?? ['sustained-concurrent', 'burst-concurrent', 'slow-agent', 'slow-websocket', 'agent-reconnect', 'flash-recovery'];
const phaseNames = [...scenarioNames];
const scenarioOf = (round, name) => round.scenarios?.find(scenario => scenario.name === name);

function groupSummary(rows) {
  const startup = {
    hostReadyMs: stats(rows.map(row => value(row, round => round.hostReadyMs))),
    frontendColdMs: stats(rows.map(row => value(row, round => round.frontendColdMs))),
    frontendReadyColdMs: stats(rows.map(row => value(row, round => round.frontendReadyColdMs))),
    frontendWarmMs: stats(rows.map(row => value(row, round => round.frontendWarmMs))),
    frontendReadyWarmMs: stats(rows.map(row => value(row, round => round.frontendReadyWarmMs))),
    flashMs: stats(rows.map(row => value(row, round => round.flash?.durationMs))),
    hostElectronNode: rows.map(row => row.round.host?.versions?.node ?? null),
    electron: rows.map(row => row.round.host?.versions?.electron ?? null),
  };
  const scenarios = scenarioNames.map(name => {
    const get = extractor => stats(rows.map(row => value(row, round => extractor(scenarioOf(round, name)))));
    return {
      name,
      count: scenarioOf(rows[0].round, name)?.count ?? null,
      delayMs: scenarioOf(rows[0].round, name)?.delayMs ?? null,
      throughputBytesPerSecond: get(scenario => scenario?.receiverThroughputBytesPerSecond),
      inputRateBytesPerSecond: get(scenario => scenario?.inputRateBytesPerSecond),
      wsP50Ms: get(scenario => scenario?.wsLatency?.p50),
      wsP95Ms: get(scenario => scenario?.wsLatency?.p95),
      wsSamples: stats(rows.map(row => value(row, round => scenarioOf(round, name)?.wsLatency?.n))),
      mcpRttP50Ms: get(scenario => scenario?.mcpRtt?.p50),
      mcpRttP95Ms: get(scenario => scenario?.mcpRtt?.p95),
      mcpSamples: stats(rows.map(row => value(row, round => scenarioOf(round, name)?.mcpRtt?.n))),
      domP50Ms: get(scenario => scenario?.domLatency?.p50),
      domP95Ms: get(scenario => scenario?.domLatency?.p95),
      domSamples: stats(rows.map(row => value(row, round => scenarioOf(round, name)?.domLatency?.n))),
      wsLoss: stats(rows.map(row => value(row, round => scenarioOf(round, name)?.wsIds?.missingCount))),
      wsDuplicates: stats(rows.map(row => value(row, round => scenarioOf(round, name)?.wsIds?.duplicateCount))),
      mcpLoss: stats(rows.map(row => value(row, round => scenarioOf(round, name)?.mcpIdIntegrity?.missingCount))),
      mcpDuplicates: stats(rows.map(row => value(row, round => scenarioOf(round, name)?.mcpIdIntegrity?.duplicateCount))),
    };
  });
  const memory = ['idle-end', ...phaseNames, 'warm-frontend'].map(phase => {
    const rowsMemory = rows.map(row => memoryAt(row.round, phase));
    return {
      phase,
      runtimeMiB: stats(rowsMemory.map(row => row.runtimeMiB)),
      treeMiB: stats(rowsMemory.map(row => row.treeMiB)),
      processCounts: rowsMemory.map(row => row.processCount),
    };
  });
  const cpu = [['idle', 'idle-start', 'idle-end'], ...phaseNames.map(name => [name, `${name}-start`, name])].map(([phase, start, end]) => {
    const rowsCpu = rows.map(row => cpuBetween(row.round, start, end));
    return {
      phase,
      runtimeOneCorePercent: stats(rowsCpu.map(row => row.runtimePercent)),
      treeOneCorePercent: stats(rowsCpu.map(row => row.treePercent)),
      seconds: rowsCpu.map(row => row.seconds),
    };
  });
  const persistence = rows.map(row => {
    const last = row.round.scenarios?.at(-1)?.hostStats?.persistence ?? null;
    const raw = row.round.scenarios?.at(-1)?.hostStats?.raw ?? null;
    const shutdown = row.round.shutdown?.stats ?? null;
    return {
      round: row.entry.round,
      accepted: last?.acceptedLines ?? null,
      persisted: last?.persistedLines ?? null,
      durable: last?.durableLines ?? null,
      rejected: last?.rejectedLines ?? null,
      failure: last?.failure ?? null,
      drainTimedOut: last?.drainTimedOut ?? null,
      rawStreamBytes: raw?.streamBytes ?? null,
      rawPersistedBytes: raw?.persistedBytes ?? null,
      rawLostBytes: raw?.lostBytes ?? null,
      shutdownBeforeDurable: shutdown?.before?.persistence?.durableLines ?? null,
      shutdownAfterDurable: shutdown?.after?.persistence?.durableLines ?? null,
    };
  });
  const noise = rows.map(row => ({ round: row.entry.round, before: row.round.noiseBefore ?? null, after: row.round.noiseAfter ?? null }));
  return { rounds: rows.map(row => ({ round: row.entry.round, dir: row.entry.dir, attempt: row.round.meta?.attempt })), startup, scenarios, memory, cpu, persistence, noise };
}

const summary = {
  schema: 'skylight-runtime-retest-summary/1',
  generatedAt: new Date().toISOString(),
  evidence,
  groups: { A: groupSummary(byLabel.A), B: groupSummary(byLabel.B) },
  rawRounds: rounds.map(row => ({
    round: row.entry.round,
    pair: row.entry.pair,
    position: row.entry.position,
    label: row.entry.label,
    dir: row.entry.dir,
    hostReadyMs: row.round.hostReadyMs,
    frontendColdMs: row.round.frontendColdMs,
    frontendWarmMs: row.round.frontendWarmMs,
    flashMs: row.round.flash?.durationMs,
    noiseBefore: row.round.noiseBefore,
    noiseAfter: row.round.noiseAfter,
  })),
};

// ── 对照 ───────────────────────────────────────────────────────────────
const metricDefs = [];
for (const key of ['hostReadyMs', 'frontendColdMs', 'frontendReadyColdMs', 'frontendWarmMs', 'frontendReadyWarmMs', 'flashMs']) {
  metricDefs.push({ key: `startup.${key}`, unit: 'ms', better: 'lower', resolution: 1, extract: round => round[key] ?? (key === 'flashMs' ? round.flash?.durationMs : null) });
}
for (const name of scenarioNames) {
  const base = `scenario.${name}`;
  metricDefs.push(
    { key: `${base}.throughput`, unit: 'B/s', better: 'higher', resolution: 1, extract: round => scenarioOf(round, name)?.receiverThroughputBytesPerSecond },
    { key: `${base}.wsP50`, unit: 'ms', better: 'lower', resolution: 1, extract: round => scenarioOf(round, name)?.wsLatency?.p50 },
    { key: `${base}.wsP95`, unit: 'ms', better: 'lower', resolution: 1, extract: round => scenarioOf(round, name)?.wsLatency?.p95 },
    { key: `${base}.mcpP50`, unit: 'ms', better: 'lower', resolution: 0.1, extract: round => scenarioOf(round, name)?.mcpRtt?.p50 },
    { key: `${base}.mcpP95`, unit: 'ms', better: 'lower', resolution: 0.1, extract: round => scenarioOf(round, name)?.mcpRtt?.p95 },
    { key: `${base}.domP50`, unit: 'ms', better: 'lower', resolution: 1, extract: round => scenarioOf(round, name)?.domLatency?.p50 },
    { key: `${base}.domP95`, unit: 'ms', better: 'lower', resolution: 1, extract: round => scenarioOf(round, name)?.domLatency?.p95 },
  );
}
for (const phase of ['idle-end', ...phaseNames, 'warm-frontend']) {
  metricDefs.push(
    { key: `memory.${phase}.runtimeMiB`, unit: 'MiB', better: 'lower', resolution: 0.01, extract: round => memoryAt(round, phase).runtimeMiB },
    { key: `memory.${phase}.treeMiB`, unit: 'MiB', better: 'lower', resolution: 0.01, extract: round => memoryAt(round, phase).treeMiB },
  );
}
for (const phase of ['idle', ...phaseNames]) {
  const start = phase === 'idle' ? 'idle-start' : `${phase}-start`;
  const end = phase === 'idle' ? 'idle-end' : phase;
  metricDefs.push(
    { key: `cpu.${phase}.runtimePercent`, unit: '% one core', better: 'lower', resolution: 0.05, extract: round => cpuBetween(round, start, end).runtimePercent },
    { key: `cpu.${phase}.treePercent`, unit: '% one core', better: 'lower', resolution: 0.05, extract: round => cpuBetween(round, start, end).treePercent },
  );
}

function pairedRows(extractor) {
  const pairs = [];
  for (const pair of [1, 2, 3]) {
    const a = byLabel.A.find(row => row.entry.pair === pair);
    const b = byLabel.B.find(row => row.entry.pair === pair);
    pairs.push({
      pair,
      aRound: a?.entry.round ?? null,
      bRound: b?.entry.round ?? null,
      a: a === undefined ? null : value(a, extractor),
      b: b === undefined ? null : value(b, extractor),
    });
  }
  return pairs;
}
function verdictFor(aStats, bStats, pairs, better, resolution = 0) {
  if (aStats.n < 3 || bStats.n < 3) return { verdict: '证据不足（样本不足）', directionConsistent: null, inNoise: null };
  if (pairs.some(pair => pair.a === null || pair.b === null)) return { verdict: '证据不足（配对缺失）', directionConsistent: null, inNoise: null };
  const diffs = pairs.map(pair => pair.b - pair.a);
  const signs = diffs.map(diff => Math.sign(diff));
  const nonZero = signs.filter(sign => sign !== 0);
  const directionConsistent = nonZero.length === 0 || nonZero.every(sign => sign === nonZero[0]);
  const medianDiff = stats(diffs).median;
  const noiseBand = Math.max(aStats.range ?? 0, bStats.range ?? 0);
  const rangesOverlap = !(aStats.max < bStats.min || bStats.max < aStats.min);
  const inNoise = Math.abs(medianDiff) <= noiseBand / 2;
  let verdict;
  if (!directionConsistent) verdict = '证据不足（方向不一致）';
  else if (Math.abs(medianDiff) <= resolution) verdict = '持平（测量分辨率内）';
  else if (inNoise && rangesOverlap) verdict = '持平（差值在噪声内）';
  else if (rangesOverlap) verdict = '证据不足（范围重叠）';
  else if (better === 'lower' ? medianDiff < 0 : medianDiff > 0) verdict = '改善';
  else verdict = '退化';
  return { verdict, directionConsistent, inNoise, rangesOverlap, diffs, medianDiff, noiseBand };
}
const comparisons = [];
for (const definition of metricDefs) {
  const aValues = byLabel.A.map(row => value(row, definition.extract));
  const bValues = byLabel.B.map(row => value(row, definition.extract));
  const aStats = stats(aValues);
  const bStats = stats(bValues);
  const pairs = pairedRows(definition.extract);
  const verdict = verdictFor(aStats, bStats, pairs, definition.better, definition.resolution ?? 0);
  const changePct = aStats.median === null || aStats.median === 0 || verdict.medianDiff === undefined
    ? null
    : (verdict.medianDiff / Math.abs(aStats.median)) * 100;
  comparisons.push({
    metric: definition.key,
    unit: definition.unit,
    better: definition.better,
    resolution: definition.resolution ?? 0,
    A: { ...aStats, values: aValues },
    B: { ...bStats, values: bValues },
    pairs,
    pairedDiffMedian: verdict.medianDiff ?? null,
    changePct,
    directionConsistent: verdict.directionConsistent,
    rangesOverlap: verdict.rangesOverlap ?? null,
    noiseBand: verdict.noiseBand ?? null,
    inNoise: verdict.inNoise,
    verdict: verdict.verdict,
  });
}
const compare = {
  schema: 'skylight-runtime-retest-compare/1',
  generatedAt: new Date().toISOString(),
  evidence,
  groups: summary.groups,
  comparisons,
  caveats: [
    'A/B 每版仅 3 轮。判定顺序：3 对配对差方向不一致 → 证据不足；|中位差| ≤ 测量分辨率 → 持平（分辨率内）；组内范围重叠且差值 ≤ 噪声带一半 → 持平（噪声内）；范围重叠但差值更大 → 证据不足（范围重叠）；范围不重叠且方向一致才判改善/退化。',
    '测量分辨率：Date.now 计时（WS/DOM）按 1ms，MCP RTT 按 0.1ms，内存按 0.01MiB，CPU 按 0.05 个百分点；小于分辨率的变化不宣称胜负。',
    'MCP 在突发/停读/慢观察段每轮可能只有 1 个计时样本，P50=P95 是单值，不构成尾延迟分布。',
    '内存是阶段末 PrivateMemorySize64，不是 RSS/峰值；CPU 是累计 CPU 秒差/墙钟差，100% 代表一个逻辑核。',
    'DOM 是 MutationObserver 检出非零布局高度的叶节点，可能含 overscan，不证明视口裁剪后的可见性或屏幕像素。',
    '吞吐从最后一行 WS 收到时间减第一行注入时间计算；慢观察段包含主动暂停，不代表容量上限。',
  ],
};

function fmt(value, digits = 2) {
  return value === null || value === undefined || !Number.isFinite(value) ? '—' : Number(value).toFixed(digits);
}
function spread(stat) {
  return `${fmt(stat.median)} [${fmt(stat.min)}, ${fmt(stat.max)}] (n=${stat.n})`;
}
const lines = [];
lines.push('# A/B 性能对照（自动生成）', '');
lines.push(`证据目录：\`${evidence}\``, '');
lines.push('## 启动与恢复', '', '| 指标 | A ce1a8b4 中位 [min,max] | B f1630e0 中位 [min,max] | 配对差中位 | 变化率 | 判定 |', '|---|---:|---:|---:|---:|---|');
for (const row of comparisons.filter(row => row.metric.startsWith('startup.'))) {
  lines.push(`| ${row.metric.slice(8)} | ${spread(row.A)} | ${spread(row.B)} | ${fmt(row.pairedDiffMedian)} ${row.unit} | ${row.changePct === null ? '—' : fmt(row.changePct, 1) + '%'} | ${row.verdict} |`);
}
lines.push('', '## 六场景延迟与吞吐', '', '| 指标 | A 中位 [min,max] | B 中位 [min,max] | 配对差中位 | 变化率 | 判定 |', '|---|---:|---:|---:|---:|---|');
for (const row of comparisons.filter(row => row.metric.startsWith('scenario.'))) {
  lines.push(`| ${row.metric.slice(9)} | ${spread(row.A)} | ${spread(row.B)} | ${fmt(row.pairedDiffMedian)} ${row.unit} | ${row.changePct === null ? '—' : fmt(row.changePct, 1) + '%'} | ${row.verdict} |`);
}
lines.push('', '## 私有内存（阶段末）', '', '| 指标 | A 中位 [min,max] | B 中位 [min,max] | 配对差中位 | 变化率 | 判定 |', '|---|---:|---:|---:|---:|---|');
for (const row of comparisons.filter(row => row.metric.startsWith('memory.'))) {
  lines.push(`| ${row.metric.slice(7)} | ${spread(row.A)} | ${spread(row.B)} | ${fmt(row.pairedDiffMedian)} ${row.unit} | ${row.changePct === null ? '—' : fmt(row.changePct, 1) + '%'} | ${row.verdict} |`);
}
lines.push('', '## CPU（单逻辑核百分比）', '', '| 指标 | A 中位 [min,max] | B 中位 [min,max] | 配对差中位 | 变化率 | 判定 |', '|---|---:|---:|---:|---:|---|');
for (const row of comparisons.filter(row => row.metric.startsWith('cpu.'))) {
  lines.push(`| ${row.metric.slice(4)} | ${spread(row.A)} | ${spread(row.B)} | ${fmt(row.pairedDiffMedian)} ${row.unit} | ${row.changePct === null ? '—' : fmt(row.changePct, 1) + '%'} | ${row.verdict} |`);
}
lines.push('', '## 说明', '', ...compare.caveats.map(caveat => `- ${caveat}`), '');
writeFileSync(join(evidence, 'summary.json'), JSON.stringify(summary, null, 2));
writeFileSync(join(evidence, 'compare.json'), JSON.stringify(compare, null, 2));
writeFileSync(join(evidence, 'compare.md'), lines.join('\n'));
const counts = Object.fromEntries(['改善', '退化', '持平（测量分辨率内）', '持平（差值在噪声内）', '证据不足（方向不一致）', '证据不足（范围重叠）', '证据不足（样本不足）', '证据不足（配对缺失）'].map(label => [label, comparisons.filter(row => row.verdict === label).length]));
console.log(JSON.stringify({ ok: true, comparisons: comparisons.length, counts, output: join(evidence, 'compare.md') }));
