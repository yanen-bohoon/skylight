#!/usr/bin/env node
// R3 汇总：从各轮 round.json / samples.csv / load.json 计算中位数、配对差（保留异常值），
// 并用 samples.csv 独立复算 CPU/内存末行与 CPU%，核对 summary 可由 CSV 复原。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPT_DIR, '..', '..', '..', '..');
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const ROUNDS = resolve(option('rounds', join(REPO, 'deliverables', 'rune-prototype', 'evidence', 'r3', 'rounds')));
const SUMMARY_DIR = resolve(option('summary-dir', join(REPO, 'deliverables', 'rune-prototype', 'evidence', 'r3')));
mkdirSync(SUMMARY_DIR, { recursive: true });
const runOrder = JSON.parse(readFileSync(join(ROUNDS, 'run-order.json'), 'utf8'));

function parseCsv(path) {
  const text = readFileSync(path, 'utf8').replace(/^﻿/, '').trim();
  const lines = text.split(/\r?\n/).filter(Boolean);
  const header = lines[0].split(',');
  return lines.slice(1).map(line => {
    const parts = line.split(',');
    const row = {};
    header.forEach((h, i) => { row[h] = parts[i] ?? ''; });
    return row;
  });
}
const numeric = v => (v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
function statistics(values) {
  const finite = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (finite.length === 0) return { n: 0, median: null, min: null, max: null, mean: null, values: [] };
  const sorted = [...finite].sort((a, b) => a - b);
  const median = sorted.length % 2 === 1 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const mean = finite.reduce((a, b) => a + b, 0) / finite.length;
  const round = (x, d = 3) => (x === null ? null : Number(x.toFixed(d)));
  return {
    n: finite.length,
    median: round(median),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    mean: round(mean),
    values: finite.map(v => round(v)),
  };
}

const rounds = [];
for (const entry of runOrder.order ?? []) {
  const dir = entry.outDir;
  const roundPath = join(dir, 'round.json');
  if (!existsSync(roundPath)) {
    rounds.push({ entry, error: 'missing round.json' });
    continue;
  }
  const round = JSON.parse(readFileSync(roundPath, 'utf8'));
  const samplesPath = join(dir, 'samples.csv');
  const samples = existsSync(samplesPath) ? parseCsv(samplesPath) : [];
  const first = samples[0] ?? null;
  const last = samples[samples.length - 1] ?? null;
  const wallMs = first && last ? Number(last.epoch_ms) - Number(first.epoch_ms) : null;
  const recompute = first && last ? {
    rows: samples.length,
    wall_ms: wallMs,
    frontend_cpu_delta_s: Number((Number(last.frontend_cpu_s) - Number(first.frontend_cpu_s)).toFixed(6)),
    host_cpu_delta_s: Number((Number(last.host_cpu_s) - Number(first.host_cpu_s)).toFixed(6)),
    tree_cpu_delta_s: Number((Number(last.tree_cpu_s) - Number(first.tree_cpu_s)).toFixed(6)),
    frontend_core_percent: Number((100 * (Number(last.frontend_cpu_s) - Number(first.frontend_cpu_s)) / (wallMs / 1000)).toFixed(2)),
    host_core_percent: Number((100 * (Number(last.host_cpu_s) - Number(first.host_cpu_s)) / (wallMs / 1000)).toFixed(2)),
    tree_core_percent: Number((100 * (Number(last.tree_cpu_s) - Number(first.tree_cpu_s)) / (wallMs / 1000)).toFixed(2)),
    frontend_private_last: Number(last.frontend_private),
    host_private_last: Number(last.host_private),
    tree_private_last: Number(last.tree_private),
    frontend_gpu_dedicated_last: Number(last.frontend_gpu_dedicated),
    frontend_gpu_shared_last: Number(last.frontend_gpu_shared),
    tree_gpu_dedicated_last: Number(last.tree_gpu_dedicated),
    tree_gpu_shared_last: Number(last.tree_gpu_shared),
    frontend_pids_last: last.frontend_pids,
    host_pids_last: last.host_pids,
  } : null;
  const declared = round.sampler?.endpointsFromCsv ?? null;
  const csvMatches = recompute !== null && declared !== null && Boolean(
    recompute.frontend_cpu_delta_s === declared.frontend_cpu_delta_s
    && recompute.host_cpu_delta_s === declared.host_cpu_delta_s
    && recompute.tree_cpu_delta_s === declared.tree_cpu_delta_s
    && recompute.frontend_core_percent === declared.frontend_core_percent
    && recompute.host_core_percent === declared.host_core_percent
    && recompute.tree_core_percent === declared.tree_core_percent
    && recompute.frontend_private_last === round.sampler?.memoryLast?.frontend_private
    && recompute.host_private_last === round.sampler?.memoryLast?.host_private
    && recompute.tree_private_last === round.sampler?.memoryLast?.tree_private
  );
  rounds.push({ entry, dir, round, pair: entry.pair, position: entry.position, samplesRows: samples.length, csvRecompute: recompute, csvMatchesDeclared: csvMatches });
}

const ok = rounds.filter(r => r.round && r.entry.exitCode === 0);
const labels = ['electron', 'rune'];
const metricDefs = [
  { key: 'load_lines_per_second', label: '实际负载行/s', get: r => r.round.load?.actualLinesPerSecond, digits: 1 },
  { key: 'load_bytes_per_second', label: '实际负载 B/s（含 CRLF）', get: r => r.round.load?.actualBytesPerSecond, digits: 0 },
  { key: 'load_lines_generated', label: '生成行数（流窗口）', get: r => r.round.load?.linesGenerated, digits: 0 },
  { key: 'frontend_private_bytes', label: '前端 Private（末样本，B）', get: r => r.round.sampler?.memoryLast?.frontend_private, digits: 0 },
  { key: 'host_private_bytes', label: 'Host Private（末样本，B）', get: r => r.round.sampler?.memoryLast?.host_private, digits: 0 },
  { key: 'tree_private_bytes', label: '整树 Private（末样本，B）', get: r => r.round.sampler?.memoryLast?.tree_private, digits: 0 },
  { key: 'frontend_ws_bytes', label: '前端 WorkingSet（末样本，B）', get: r => r.round.sampler?.memoryLast?.frontend_ws, digits: 0 },
  { key: 'host_ws_bytes', label: 'Host WorkingSet（末样本，B）', get: r => r.round.sampler?.memoryLast?.host_ws, digits: 0 },
  { key: 'tree_ws_bytes', label: '整树 WorkingSet（末样本，B）', get: r => r.round.sampler?.memoryLast?.tree_ws, digits: 0 },
  { key: 'frontend_cpu_delta_s', label: '前端 CPU 秒差（CSV 首末行）', get: r => r.round.sampler?.endpointsFromCsv?.frontend_cpu_delta_s, digits: 3 },
  { key: 'host_cpu_delta_s', label: 'Host CPU 秒差', get: r => r.round.sampler?.endpointsFromCsv?.host_cpu_delta_s, digits: 3 },
  { key: 'tree_cpu_delta_s', label: '整树 CPU 秒差', get: r => r.round.sampler?.endpointsFromCsv?.tree_cpu_delta_s, digits: 3 },
  { key: 'frontend_core_percent', label: '前端 CPU（% 单核）', get: r => r.round.sampler?.endpointsFromCsv?.frontend_core_percent, digits: 2 },
  { key: 'host_core_percent', label: 'Host CPU（% 单核）', get: r => r.round.sampler?.endpointsFromCsv?.host_core_percent, digits: 2 },
  { key: 'tree_core_percent', label: '整树 CPU（% 单核）', get: r => r.round.sampler?.endpointsFromCsv?.tree_core_percent, digits: 2 },
  { key: 'frontend_gpu_dedicated_bytes', label: '前端 GPU Dedicated（精确 PID 和，B）', get: r => r.round.sampler?.gpuLast?.frontend_gpu_dedicated, digits: 0 },
  { key: 'frontend_gpu_shared_bytes', label: '前端 GPU Shared（精确 PID 和，B）', get: r => r.round.sampler?.gpuLast?.frontend_gpu_shared, digits: 0 },
  { key: 'tree_gpu_dedicated_bytes', label: '整树 GPU Dedicated（B）', get: r => r.round.sampler?.gpuLast?.tree_gpu_dedicated, digits: 0 },
  { key: 'tree_gpu_shared_bytes', label: '整树 GPU Shared（B）', get: r => r.round.sampler?.gpuLast?.tree_gpu_shared, digits: 0 },
  { key: 'frame_intervals_n', label: '帧间隔样本数', get: r => r.round.frames?.intervalsMs?.n, digits: 0 },
  { key: 'frame_interval_median_ms', label: '帧间隔中位（ms）', get: r => r.round.frames?.intervalsMs?.median, digits: 3 },
  { key: 'frame_interval_p50_ms', label: '帧间隔 p50（ms）', get: r => r.round.frames?.intervalsMs?.p50, digits: 3 },
  { key: 'frame_interval_p95_ms', label: '帧间隔 p95（ms）', get: r => r.round.frames?.intervalsMs?.p95, digits: 3 },
  { key: 'frame_interval_p99_ms', label: '帧间隔 p99（ms）', get: r => r.round.frames?.intervalsMs?.p99, digits: 3 },
  { key: 'frame_interval_max_ms', label: '帧间隔 max（ms）', get: r => r.round.frames?.intervalsMs?.max, digits: 3 },
  { key: 'frame_interval_mean_ms', label: '帧间隔 mean（ms）', get: r => r.round.frames?.intervalsMs?.mean, digits: 3 },
  { key: 'frame_over50ms', label: '帧间隔 >50ms 次数', get: r => r.round.frames?.intervalsMs?.over50ms, digits: 0 },
  { key: 'frame_over100ms', label: '帧间隔 >100ms 次数', get: r => r.round.frames?.intervalsMs?.over100ms, digits: 0 },
  { key: 'frames_presented_or_displayed', label: '呈现帧数', get: r => r.round.frames?.displayedFrames ?? r.round.frames?.presentedWithTimestamp, digits: 0 },
  { key: 'rune_frame_cpu_median_ms', label: 'Rune 帧 CPU 工作（update+encode 中位，ms）', get: r => r.round.frames?.frameCpuWorkMs?.median, digits: 3 },
  { key: 'rune_frame_cpu_p95_ms', label: 'Rune 帧 CPU 工作 p95（ms）', get: r => r.round.frames?.frameCpuWorkMs?.p95, digits: 3 },
  { key: 'rune_encoded_interval_median_ms', label: 'Rune 提交间隔中位（ms，辅助）', get: r => r.round.frames?.encodedIntervalMs?.median, digits: 3 },
];

const byLabel = {};
for (const label of labels) {
  const list = ok.filter(r => r.round.app === label);
  byLabel[label] = {
    rounds: list.length,
    metrics: Object.fromEntries(metricDefs.map(def => [def.key, statistics(list.map(def.get).filter(v => v !== null && v !== undefined))])),
  };
}

// 配对差：Rune - Electron（同 pair 内）
const pairs = [];
const pairCount = runOrder.pairs ?? Math.max(...ok.map(r => r.pair ?? 0), 0);
for (let pair = 1; pair <= pairCount; pair += 1) {
  const e = ok.find(r => r.pair === pair && r.round.app === 'electron');
  const r = ok.find(x => x.pair === pair && x.round.app === 'rune');
  if (!e || !r) { pairs.push({ pair, incomplete: true }); continue; }
  const diffs = {};
  for (const def of metricDefs) {
    const ev = def.get(e); const rv = def.get(r);
    diffs[def.key] = (typeof ev === 'number' && typeof rv === 'number' && Number.isFinite(ev) && Number.isFinite(rv)) ? Number((rv - ev).toFixed(def.digits ?? 3)) : null;
  }
  pairs.push({ pair, electronTag: e.round.tag, runeTag: r.round.tag, diffs, electronValues: Object.fromEntries(metricDefs.map(d => [d.key, d.get(e)])), runeValues: Object.fromEntries(metricDefs.map(d => [d.key, d.get(r)])) });
}
const paired = {};
for (const def of metricDefs) {
  const vals = pairs.filter(p => !p.incomplete && typeof p.diffs[def.key] === 'number').map(p => p.diffs[def.key]);
  const positive = vals.filter(v => v > 0).length;
  const negative = vals.filter(v => v < 0).length;
  const zero = vals.filter(v => v === 0).length;
  paired[def.key] = {
    label: `${def.label}，配对差 Rune − Electron`,
    direction: vals.length === 0 ? 'no-data' : positive === vals.length ? 'all Rune > Electron' : negative === vals.length ? 'all Rune < Electron' : zero === vals.length ? 'all equal' : 'mixed',
    positive, negative, zero,
    ...statistics(vals),
  };
}

// 一致性/有效性检查
const loadConfigHashes = [...new Set(ok.map(r => r.round.config?.sha256))];
const expectedLine = /^B\d{8} x{990}\r\n$/;
const loadFirstSamples = [...new Set(ok.map(r => r.round.load?.lineSamples?.first))];
const loadSamplesValid = ok.every(r => {
  const ls = r.round.load?.lineSamples;
  return ls && [ls.first, ls.mid, ls.last].every(line => typeof line === 'string' && expectedLine.test(line) && Buffer.byteLength(line) === 1002);
});
const validation = {
  roundsCompleted: ok.length,
  roundsPlanned: runOrder.plannedRounds,
  failedRounds: (runOrder.order ?? []).filter(e => e.exitCode !== 0).length,
  allCsvRecomputeMatches: rounds.filter(r => r.round).every(r => r.csvMatchesDeclared === true),
  csvRecomputeDetail: rounds.filter(r => r.round).map(r => ({ tag: r.round.tag, app: r.round.app, pair: r.round.pair, matches: r.csvMatchesDeclared, rows: r.round.sampler?.rows, csvRows: r.csvRecompute?.rows })),
  loadConfigHashSingle: loadConfigHashes.length === 1,
  loadConfigHashes,
  loadLineSamplesValidAcrossRounds: loadSamplesValid,
  loadFirstSampleIdenticalAcrossRounds: loadFirstSamples.length === 1,
  allRealUserDirsUnchanged: ok.every(r => r.round.isolation?.realUserDirsUnchanged === true),
  allLoadActualLinesPerSecondBetween: ok.every(r => (r.round.load?.actualLinesPerSecond ?? 0) >= 880 && (r.round.load?.actualLinesPerSecond ?? 0) <= 915),
  freezeCommitArg: runOrder.freezeCommitArg,
  repoHeadAtStart: runOrder.repoHeadAtStart,
  hostSnapshot: runOrder.paths?.hostSnapshot,
  frameSources: {
    electron: [...new Set(ok.filter(r => r.round.app === 'electron').map(r => r.round.frames?.source))],
    rune: [...new Set(ok.filter(r => r.round.app === 'rune').map(r => r.round.frames?.source))],
  },
  runePresentedCoverage: ok.filter(r => r.round.app === 'rune').map(r => ({
    tag: r.round.tag,
    presentedWithTimestamp: r.round.frames?.presentedWithTimestamp,
    presentedWithoutTimestamp: r.round.frames?.presentedWithoutTimestamp,
  })),
  electronDuplicateFrameDisplayedTimestamps: ok.filter(r => r.round.app === 'electron').map(r => r.round.frames?.duplicateFrameDisplayedTimestamps ?? 0),
};

const summary = {
  schema: 'skylight-r3-summary/1',
  generatedAt: new Date().toISOString(),
  runOrder: {
    startedAt: runOrder.startedAt, finishedAt: runOrder.finishedAt, runTag: runOrder.runTag,
    node: runOrder.node, platform: runOrder.platform, os: runOrder.os, host: runOrder.host,
    paths: runOrder.paths, loadProfile: runOrder.loadProfile,
    noiseBefore: runOrder.noiseBefore, noiseAfter: runOrder.noiseAfter,
  },
  validation,
  perLabel: byLabel,
  pairs,
  paired,
  rounds: rounds.map(r => r.round ? ({
    sequence: r.entry.sequence, pair: r.pair, position: r.position, app: r.round.app, tag: r.round.tag, outDir: r.dir,
    commit: r.round.commit,
    load: r.round.load,
    loadWindow: {
      streamStartEpoch: r.round.sampler?.window?.streamStartEpoch,
      streamEndEpoch: r.round.sampler?.window?.streamEndEpoch,
      measureEndEpoch: r.round.sampler?.window?.measureEndEpoch,
      samplerWindowMs: r.round.sampler?.window?.wallMs,
    },
    endpointsFromCsv: r.round.sampler?.endpointsFromCsv,
    memoryLast: r.round.sampler?.memoryLast,
    memoryMedian: r.round.sampler?.memoryMedian,
    gpuLast: r.round.sampler?.gpuLast,
    pids: r.round.sampler?.pids,
    frames: r.round.frames,
    window: r.round.window,
    appInfo: r.round.appInfo,
    csvMatchesDeclared: r.csvMatchesDeclared,
    csvRecompute: r.csvRecompute,
    cleanup: r.round.cleanup,
    isolation: r.round.isolation,
    errors: r.round.errors, warnings: r.round.warnings,
  }) : { tag: r.entry.tag, error: r.error }),
};
writeFileSync(join(SUMMARY_DIR, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');

function fmtStat(s, digits) {
  if (!s || s.n === 0) return '—';
  const f = v => (v === null || v === undefined ? '—' : Number(v).toFixed(digits));
  return `${f(s.median)} [${f(s.min)}, ${f(s.max)}] (n=${s.n})`;
}
const lines = [];
lines.push('# R3 冻结后同负载交替复测汇总（Electron 0.4.0 安装版 vs Rune release）');
lines.push('');
lines.push(`- 生成时间：${summary.generatedAt}`);
lines.push(`- 轮数：${validation.roundsCompleted}/${validation.roundsPlanned} 成功（${runOrder.pairs} 对 AB/BA/AB/BA；每对同负载串行）`);
lines.push(`- 冻结提交（参数）：${validation.freezeCommitArg ?? '未指定'}；测量时仓库 HEAD：${validation.repoHeadAtStart}`);
lines.push(`- 主机快照：label=${validation.hostSnapshot?.label} commit=${validation.hostSnapshot?.commit}`);
const configFile = JSON.parse(readFileSync(runOrder.paths.config.path, 'utf8'));
lines.push(`- 配置：${runOrder.paths?.config?.path} SHA256=${runOrder.paths?.config?.sha256}；lineBytes=${configFile.input.lineBytes}（fillerLength=${configFile.input.fillerLength}，${configFile.input.charactersExcludingEol} 字符 + CRLF）`);
lines.push(`- Rune exe：${runOrder.paths?.runeExe?.path} bytes=${runOrder.paths?.runeExe?.bytes} SHA256=${runOrder.paths?.runeExe?.sha256}`);
lines.push(`- Electron 安装版：${runOrder.paths?.installedElectron?.path} bytes=${runOrder.paths?.installedElectron?.bytes} SHA256=${runOrder.paths?.installedElectron?.sha256}`);
lines.push(`- 环境：${runOrder.os?.caption ?? ''} / ${runOrder.os?.os ?? ''}；CPU=${runOrder.host?.cpus}（${runOrder.host?.logicalCpus} 逻辑核）；内存=${runOrder.host?.memoryBytes} B；GPU=${JSON.stringify(runOrder.os?.gpu ?? null)}`);
lines.push(`- 校验：CSV 独立复算一致=${validation.allCsvRecomputeMatches}；配置哈希唯一=${validation.loadConfigHashSingle}；行样本格式/长度有效=${validation.loadLineSamplesValidAcrossRounds} 且首行各轮一致=${validation.loadFirstSampleIdenticalAcrossRounds}；真实用户目录未变=${validation.allRealUserDirsUnchanged}；实际行速率都在 880–915/s=${validation.allLoadActualLinesPerSecondBetween}`);
lines.push('');
lines.push('## 1. 每版中位数 [min, max]（4 轮；保留全部异常值）');
lines.push('');
lines.push('| 指标 | Electron（稳定版安装壳） | Rune（冻结 release） |');
lines.push('|---|---|---|');
for (const def of metricDefs) {
  lines.push(`| ${def.label} | ${fmtStat(byLabel.electron.metrics[def.key], def.digits)} | ${fmtStat(byLabel.rune.metrics[def.key], def.digits)} |`);
}
lines.push('');
lines.push('## 2. 配对差（同 pair 内 Rune − Electron；保留异常值）');
lines.push('');
lines.push('| 指标（配对差 Rune − Electron） | 各对差值 | 中位 [min,max] | 方向 |');
lines.push('|---|---|---|---|');
for (const def of metricDefs) {
  const p = paired[def.key];
  lines.push(`| ${def.label} | ${p.values.join(', ') || '—'} | ${fmtStat(p, def.digits)} | ${p.direction} |`);
}
lines.push('');
lines.push('## 3. 各轮原始值（异常值不删）');
lines.push('');
lines.push('| 轮 | pair | app | tag | 生成行/s | 生成 B/s | 前端 Private(B) | Host Private(B) | 整树 Private(B) | 前端 CPU% | Host CPU% | 整树 CPU% | 帧数 | 帧间隔中位 ms | p95 ms | max ms | 前端 GPU Ded(B) |');
lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of ok) {
  const m = r.round;
  const f = m.frames ?? {};
  lines.push(`| ${m.tag} | ${r.pair} | ${m.app} | ${m.tag} | ${m.load?.actualLinesPerSecond ?? '—'} | ${m.load?.actualBytesPerSecond ?? '—'} | ${m.sampler?.memoryLast?.frontend_private ?? '—'} | ${m.sampler?.memoryLast?.host_private ?? '—'} | ${m.sampler?.memoryLast?.tree_private ?? '—'} | ${m.sampler?.endpointsFromCsv?.frontend_core_percent ?? '—'} | ${m.sampler?.endpointsFromCsv?.host_core_percent ?? '—'} | ${m.sampler?.endpointsFromCsv?.tree_core_percent ?? '—'} | ${f.displayedFrames ?? f.presentedWithTimestamp ?? '—'} | ${f.intervalsMs?.median ?? '—'} | ${f.intervalsMs?.p95 ?? '—'} | ${f.intervalsMs?.max ?? '—'} | ${m.sampler?.gpuLast?.frontend_gpu_dedicated ?? '—'} |`);
}
lines.push('');
lines.push('## 4. 口径、不等价处与缺口（必须与数字一起读）');
lines.push('');
lines.push('- **同一负载**：同一持久化 `runtime-perf.longline.config.json`（900 行/s 目标；1000 字符/行 + CRLF = 1002 B/行；请求 900,000 字符/s / 901,800 B/s），同一隔离 fixture Host（0.4.0 组合根 + 模拟串口，配置直接引用、无临时复制；每轮实际生成行/时窗/字节见 `load.json` 与 `load-batches.ndjson`）。');
lines.push('- **前端/整树进程范围**：Electron 前端 = 安装版壳进程树（browser + renderer + GPU + utility 等，本轮 5 个进程；见每轮 pids），Rune 前端 = 单进程；Host = 隔离 fixture Host 进程树（1 个 electron.exe run-as-node）；整树 = 前端 ∪ Host。');
lines.push('- **Host 版本**：Electron 与 Rune 共用同一冻结提交导出的 Host 组合根 fixture（0.4.0 协议 + 既有 p5 隔离护栏/跳过隔离外迁移）；Electron 侧为稳定版 0.4.0 安装壳（`AppData\\Local\\Programs\\Skylight\\Skylight.exe`），隔离 `--user-data-dir` + 隔离 `SKYLIGHT_HOME`；每轮记录真实用户目录前后指纹一致。');
lines.push('- **帧间隔口径**：两侧都测**真实可见窗口**，不是离屏/headless trace。Electron 用 CDP Tracing（真实窗口 Chromium viz）的 `Display::FrameDisplayed` 事件时间戳（与 `DrawFrame`/`DCompPresenter::Present` 计数交叉核对，本轮计数一致；同毫秒重复事件已去重并记录次数）；Rune 用应用 env-gated `App::on_frame_presented` 的 Windows DXGI 实际扫描输出时间戳（`presented_ms`），缺失时间戳的帧如实计数。两套仪器不同（Chromium tracing vs 应用回调），且 Electron 客户端有 `DATA_NOTIFY_INTERVAL_MS=100` 的日志重绘节流（约 10 fps 上限），Rune 按 Host 事件驱动重绘；这是被测实现差异，不是渲染等价保证。');
lines.push('- **帧间隔窗口**：覆盖 20s 喂流 + 1.5s settle（Electron trace 另含 ~150ms 启动前窗口）；Rune 过滤 enc epoch 落入 [streamStart, measureEnd] 的 Drawn 帧及对应 pres；Electron 保存提取后的原始 `Display::FrameDisplayed` 时间戳 CSV，完整 trace 未入仓（体积大；保留事件计数与可复跑脚本）。帧间隔受 60Hz vsync 量化（16.666ms 的倍数），不要当成 GPU 渲染耗时。');
lines.push('- **CPU/内存/GPU**：采样间隔 500ms；Private/WorkingSet/CPU 为进程树求和；CPU 秒差与 % 单核仅由 `samples.csv` 首行与末行 end 端点复原（`csvRecomputeMatches` 逐轮校验）；采样窗口比 20s 负载窗口前后略宽（见每轮 `sampler.window`）；GPU 为 `GPUProcessMemory` 精确 PID 计数器求和（同一 PID 多适配器项求和），不是全 GPU 显存/利用率；Rune 单进程 GPU 只有 1 PID。');
lines.push('- **未做/缺口**：未测长时间 soak、4K/高 DPI、真实串口/设备；未测 Electron 仓库 dev 壳（采用稳定版 0.4.0 安装版壳）；Electron 侧未引用/保存完整原始 trace（只保存提取后的呈现事件与计数）；Rune 若某帧无 DXGI 时间戳则只能作缺口（本轮覆盖见 validation.runePresentedCoverage）；本报告不估算“节省比例”，也不从帧间隔结果外推 60Hz 显示流畅结论。');
lines.push('- **异常值**：所有轮次与所有采样均保留；配对差为绝对差值（Rune − Electron），未删任何离群帧/轮次。');
lines.push('');
writeFileSync(join(SUMMARY_DIR, 'summary.md'), lines.join('\n'));

console.log(JSON.stringify({
  summary: join(SUMMARY_DIR, 'summary.json'),
  markdown: join(SUMMARY_DIR, 'summary.md'),
  rounds: validation.roundsCompleted,
  validation,
  key: {
    electron: { private: byLabel.electron.metrics.frontend_private_bytes.median, treePrivate: byLabel.electron.metrics.tree_private_bytes.median, cpu: byLabel.electron.metrics.tree_core_percent.median, frameP50: byLabel.electron.metrics.frame_interval_p50_ms.median, frameP95: byLabel.electron.metrics.frame_interval_p95_ms.median },
    rune: { private: byLabel.rune.metrics.frontend_private_bytes.median, treePrivate: byLabel.rune.metrics.tree_private_bytes.median, cpu: byLabel.rune.metrics.tree_core_percent.median, frameP50: byLabel.rune.metrics.frame_interval_p50_ms.median, frameP95: byLabel.rune.metrics.frame_interval_p95_ms.median },
  },
}));
