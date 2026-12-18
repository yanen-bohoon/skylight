#!/usr/bin/env node
// 独立复算（离线）：从逐轮原始 JSON 重新计算持续段 DOM P95、整树私有内存与序列完整性，
// 不读取预计算 summary 作为输入；若 summary.json 存在，再对照其汇总值。
// 供复核者直接运行：node scripts/runtime-main-retest/recompute.mjs --evidence <dir> --pair 1
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}
const evidence = resolve(option('evidence'));
const pair = Number(option('pair', '1'));
const order = JSON.parse(readFileSync(join(evidence, 'run-order.json'), 'utf8'));
const entries = (order.validRounds ?? []).filter(entry => entry.pair === pair);
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
function nearestRank(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}
function treeMemoryMiB(round, phase) {
  const sample = round.samples?.find(row => row.phase === phase);
  if (sample === undefined) return null;
  const values = (sample.processes ?? []).map(process => process.PrivateMemorySize64).filter(value => typeof value === 'number' && Number.isFinite(value));
  return values.length === 0 ? null : values.reduce((total, value) => total + value, 0) / 1048576;
}
function sequenceCheck(values, label, first, count) {
  const expected = Array.from({ length: count }, (_, index) => first + index);
  const actual = Array.isArray(values) ? values : [];
  const unique = new Set(actual);
  return {
    label,
    n: actual.length,
    expected: count,
    exact: JSON.stringify(actual) === JSON.stringify(expected),
    missingCount: expected.filter(id => !unique.has(id)).length,
    duplicateCount: actual.length - unique.size,
    firstId: actual[0] ?? null,
    lastId: actual[actual.length - 1] ?? null,
  };
}
function recomputeRound(entry) {
  const file = join(evidence, entry.dir, 'round.json');
  const bytes = readFileSync(file);
  const round = JSON.parse(bytes);
  const sustained = round.scenarios?.find(scenario => scenario.name === 'sustained-concurrent');
  const latencies = (sustained?.domEvents ?? [])
    .filter(event => event.id >= sustained.first && event.id < sustained.first + sustained.count)
    .map(event => event.at - sustained.device.sentAt[event.id - sustained.first])
    .filter(value => Number.isFinite(value));
  const domP95 = nearestRank(latencies, 0.95);
  const domP50 = nearestRank(latencies, 0.5);
  const idleTree = treeMemoryMiB(round, 'idle-end');
  const sustainedTree = treeMemoryMiB(round, 'sustained-concurrent');
  const totalLines = (round.scenarios ?? []).reduce((total, scenario) => total + (scenario.count ?? 0), 0);
  const wsSequence = sequenceCheck(sustained?.receivedIds, 'sustained.receivedIds', sustained?.first ?? 0, sustained?.count ?? 0);
  const mcpSequence = sequenceCheck(sustained?.mcpIds, 'sustained.mcpIds', sustained?.first ?? 0, sustained?.count ?? 0);
  const archiveSequence = sequenceCheck(round.archive?.bLineIds, 'archive.bLineIds', 0, totalLines);
  return {
    round: entry.round,
    label: entry.label,
    file: entry.dir + '/round.json',
    fileSha256: sha256(bytes),
    sustainedDomP95Ms: { recomputed: domP95, reported: sustained?.domLatency?.p95 ?? null, n: latencies.length, reportedN: sustained?.domLatency?.n ?? null, match: domP95 === (sustained?.domLatency?.p95 ?? null) && latencies.length === (sustained?.domLatency?.n ?? null) },
    sustainedDomP50Ms: { recomputed: domP50, reported: sustained?.domLatency?.p50 ?? null, match: domP50 === (sustained?.domLatency?.p50 ?? null) },
    treeMemoryMiB: { idleEnd: idleTree, sustained: sustainedTree, reportedProcessCount: round.samples?.find(row => row.phase === 'idle-end')?.processes?.length ?? 0 },
    sequences: { ws: wsSequence, mcp: mcpSequence, archive: archiveSequence, allExact: wsSequence.exact && mcpSequence.exact && archiveSequence.exact },
  };
}
const rounds = entries.map(recomputeRound);
const allRounds = (order.validRounds ?? []).map(recomputeRound);
const summaryPath = join(evidence, 'summary.json');
let summaryComparison = null;
if (existsSync(summaryPath)) {
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  summaryComparison = {};
  for (const label of ['A', 'B']) {
    const labelRounds = allRounds.filter(value => value.label === label);
    const domMedian = median(labelRounds.map(value => value.sustainedDomP95Ms.recomputed).filter(value => value !== null));
    const treeMedian = median(labelRounds.map(value => value.treeMemoryMiB.sustained).filter(value => value !== null));
    const group = summary.groups?.[label];
    const memory = group?.memory?.find(item => item.phase === 'sustained-concurrent')?.treeMiB?.median ?? null;
    const dom = group?.scenarios?.find(item => item.name === 'sustained-concurrent')?.domP95Ms?.median ?? null;
    summaryComparison[label] = {
      roundsRecomputed: labelRounds.length,
      sustainedDomP95Ms: { recomputedMedian: domMedian, summaryMedian: dom, match: domMedian === dom },
      sustainedTreeMiB: { recomputedMedian: treeMedian, summaryMedian: memory, match: treeMedian === memory || (treeMedian !== null && memory !== null && Math.abs(treeMedian - memory) < 1e-9) },
    };
  }
}
const result = {
  schema: 'skylight-runtime-retest-recompute/1',
  generatedAt: new Date().toISOString(),
  evidence,
  pair,
  note: '本脚本从逐轮 raw JSON 独立重算；不读取 summary 作为输入。复核者可对任意一对运行同一命令。',
  rounds,
  allRounds: allRounds.map(round => ({ round: round.round, label: round.label, file: round.file, fileSha256: round.fileSha256, sustainedDomP95Ms: round.sustainedDomP95Ms, treeMemoryMiB: round.treeMemoryMiB, sequences: round.sequences })),
  summaryComparison,
  ok: rounds.length === 2 && rounds.every(round => round.sustainedDomP95Ms.match && round.sustainedDomP50Ms.match && round.sequences.allExact)
    && (summaryComparison === null || Object.values(summaryComparison).every(item => item.sustainedDomP95Ms.match !== false && item.sustainedTreeMiB.match !== false)),
};
writeFileSync(join(evidence, 'recompute.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ok: result.ok, rounds: rounds.map(round => ({ round: round.round, label: round.label, domP95: round.sustainedDomP95Ms, treeMiB: round.treeMemoryMiB, sequences: round.sequences })), summaryComparison }, null, 2));
process.exit(result.ok ? 0 : 1);
