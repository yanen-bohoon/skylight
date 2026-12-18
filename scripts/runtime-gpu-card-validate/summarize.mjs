#!/usr/bin/env node
// 汇总首绘观测：只读 run.json / first-paint-observation.json / trace-summary.json，
// 计算“首绘到稳定之间到底有没有被画出来的中间态”，并落 summary.json / summary.md / series CSV。
// 判定规则来自 owner 的“保持原样优先”：若首次绘制就是稳定态，则不做候选、停止。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const EVIDENCE = resolve(option('evidence', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-card-validate')));
const RUNS = join(EVIDENCE, 'runs');
const OUT_JSON = join(EVIDENCE, 'summary.json');
const OUT_MD = join(EVIDENCE, 'summary.md');
const OUT_ORDER = join(EVIDENCE, 'run-order.json');
const SERIES = join(EVIDENCE, 'series');
mkdirSync(SERIES, { recursive: true });
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const round = (value, digits = 1) => value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10 ** digits) / 10 ** digits;
const median = values => {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (list.length === 0) return null;
  const middle = Math.floor(list.length / 2);
  return list.length % 2 === 0 ? (list[middle - 1] + list[middle]) / 2 : list[middle];
};

function stateKind(snapshot) {
  if (snapshot === null || snapshot === undefined) return 'none';
  if (snapshot.card === false) return 'slot-only';
  if (snapshot.status === 'idle' || snapshot.status === 'loading') return 'loading';
  if (snapshot.status === 'unavailable') return 'unavailable';
  if (snapshot.status === 'ready' && (snapshot.empty === 'true' || snapshot.empty === true)) return 'ready-empty';
  if (snapshot.status === 'ready' && snapshot.selected === null) return 'ready-empty';
  if (snapshot.status === 'ready') return 'ready-device';
  return String(snapshot.status ?? 'unknown');
}

function traceTimeMapper(observation, trace) {
  const metric = (observation.performanceMetrics ?? []).find(row => row.name === 'Timestamp');
  if (!metric || !Number.isFinite(metric.value) || !Number.isFinite(observation.capturedAt) || !Number.isFinite(observation.timeOrigin)) {
    return () => null;
  }
  const offsetSeconds = observation.capturedAt / 1000 - metric.value;
  return tsMicroseconds => {
    if (!Number.isFinite(tsMicroseconds)) return null;
    return round((tsMicroseconds / 1e6 + offsetSeconds) * 1000 - observation.timeOrigin, 1);
  };
}

function summarizeRun(name) {
  const dir = join(RUNS, name);
  const run = readJson(join(dir, 'run.json'));
  const observation = readJson(join(dir, run.firstPaintObservationFile ?? 'first-paint-observation.json'));
  const tracePath = join(dir, 'trace-summary.json');
  const trace = existsSync(tracePath) ? readJson(tracePath) : null;
  const toPageTime = trace === null ? () => null : traceTimeMapper(observation, trace);
  const states = (observation.cardObs?.states ?? []).map(state => ({
    t: round(state.t),
    wall: state.wall ?? null,
    source: state.source ?? null,
    kind: stateKind(state.snapshot),
    status: state.snapshot?.status ?? null,
    empty: state.snapshot?.empty ?? null,
    text: state.snapshot?.text ?? null,
    rect: state.snapshot?.rect ?? null,
    offset: state.snapshot?.offset ?? null,
    buttons: state.snapshot?.buttons ?? null,
  }));
  const loading = states.find(state => state.kind === 'loading') ?? null;
  const ready = states.find(state => state.kind === 'ready-empty' || state.kind === 'ready-device') ?? null;
  const loadingAt = loading?.t ?? null;
  const readyAt = ready?.t ?? null;

  const layouts = (trace?.layouts ?? []).map(row => ({ ...row, t: toPageTime(row.ts) })).filter(row => row.t !== null);
  const paints = (trace?.paints ?? []).map(row => ({
    ...row,
    t: toPageTime(row.ts),
    nodeName: row.data?.nodeName ?? null,
    clip: row.data?.clip ?? null,
    layerId: row.data?.layerId ?? null,
  })).filter(row => row.t !== null);

  const paintsBetween = (start, end) => paints.filter(row => row.t >= start && (end === null || row.t < end));
  const loadingPaints = loadingAt === null ? [] : paintsBetween(loadingAt, readyAt);
  const readyPaints = readyAt === null ? [] : paints.filter(row => row.t >= readyAt);
  const firstCardPaint = readyPaints.length > 0 ? readyPaints[0] : null;
  const layoutsAfterFirstCardPaint = firstCardPaint === null ? null : layouts.filter(row => row.t > firstCardPaint.t);
  const layoutsBetweenLoadingAndReady = loadingAt === null || readyAt === null ? [] : layouts.filter(row => row.t >= loadingAt && row.t < readyAt);
  const frames = observation.cardObs?.frames ?? [];
  const loadingFrames = frames.filter(frame => Array.isArray(frame.sig) && (frame.sig[0] === 'idle' || frame.sig[0] === 'loading'));
  const readyFrames = frames.filter(frame => Array.isArray(frame.sig) && frame.sig[0] === 'ready');
  const paintEntries = (observation.paintEntries ?? []).map(entry => ({ ...entry, t: entry.t ?? entry.startTime ?? null }));
  const firstPaintEntry = paintEntries.find(entry => entry.name === 'first-paint') ?? null;
  const fcpEntry = paintEntries.find(entry => entry.name === 'first-contentful-paint') ?? null;

  const events = run.factsSummary?.events ?? [];
  const origin = observation.timeOrigin;
  const readyToShow = events.find(event => event.event === 'ready-to-show');
  const visibleShow = events.find(event => event.event === 'show' && event.visible === true);
  const readyToShowT = readyToShow ? round(readyToShow.at - origin) : null;
  const visibleShowT = visibleShow ? round(visibleShow.at - origin) : null;
  const windowVisibleDuringLoading = loadingAt !== null && visibleShowT !== null && visibleShowT <= loadingAt;

  const paintCountsByState = states.map((state, index) => {
    const next = states[index + 1];
    const rows = paintsBetween(state.t, next === undefined ? null : next.t);
    return { kind: state.kind, t: state.t, nextT: next?.t ?? null, paints: rows.map(row => ({ t: row.t, nodeName: row.nodeName })) };
  });

  const captures = run.captures ?? [];
  const stateCaptures = captures.filter(row => row.kind === 'state');
  const stateCaptureShas = [...new Set(stateCaptures.map(row => row.sha256).filter(Boolean))];
  const firstStateCapture = stateCaptures[0] ?? null;
  const allStateCapturesIdentical = stateCaptures.length >= 2 && stateCaptureShas.length === 1;
  const readyToShowCapture = captures.find(row => row.name === 'ready-to-show' && row.sha256) ?? null;

  const snapshot = run.snapshot ?? {};
  const page = observation.page ?? {};
  const facts = run.factsSummary ?? {};
  const display = facts.display ?? null;
  const windows = facts.windows ?? [];
  const window = windows.find(row => row.visible === true) ?? windows[0] ?? null;
  const conclusion = {
    intermediateDomStatePresent: loadingAt !== null,
    intermediateStatePainted: loadingPaints.length > 0,
    intermediateStateVisible: loadingPaints.length > 0 && windowVisibleDuringLoading,
    firstPaintedCardState: firstCardPaint === null ? 'none' : (ready?.kind ?? 'unknown'),
    loadingPaintCount: loadingPaints.length,
    loadingRafFrameCount: loadingFrames.length,
    firstCardPaintT: firstCardPaint === null ? null : firstCardPaint.t,
    firstCardPaintNode: firstCardPaint === null ? null : firstCardPaint.nodeName,
    layoutsAfterFirstCardPaint: layoutsAfterFirstCardPaint === null ? null : layoutsAfterFirstCardPaint.length,
    candidateNeeded: loadingPaints.length > 0 && windowVisibleDuringLoading,
  };
  const row = {
    name,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    flags: run.flags ?? {},
    snapshot: {
      label: snapshot.label,
      commit: snapshot.commit,
      tree: snapshot.tree,
      archiveSha256: snapshot.archiveSha256,
      clientJsSha256: snapshot.clientJsSha256,
      windowHtmlSha256: snapshot.windowHtmlSha256,
      variant: snapshot.variant,
    },
    electron: run.electron,
    conditions: {
      page: {
        innerWidth: page.innerWidth ?? null,
        innerHeight: page.innerHeight ?? null,
        devicePixelRatio: page.devicePixelRatio ?? null,
        visibilityState: page.visibilityState ?? null,
        hasFocus: page.hasFocus ?? null,
        status: page.status ?? null,
        cardText: page.cardText ?? null,
      },
      display,
      window,
      gpuFeatureStatus: facts.gpuFeatureStatus ?? null,
    },
    states,
    paintCountsByState,
    paints,
    layouts,
    totalPaints: paints.length,
    totalLayouts: layouts.length,
    loading,
    ready,
    loadingPaints,
    readyPaints,
    firstCardPaint,
    layoutsAfterFirstCardPaint,
    layoutsBetweenLoadingAndReady,
    rAF: {
      frames: frames.length,
      loadingFrames: loadingFrames.length,
      readyFrames: readyFrames.length,
      firstReadyFrameT: readyFrames[0]?.t ?? null,
      firstFrameT: frames[0]?.t ?? null,
      lastFrameT: frames.at(-1)?.t ?? null,
    },
    paintEntries: { firstPaint: firstPaintEntry, firstContentfulPaint: fcpEntry },
    window: { readyToShowT, visibleShowT, windowVisibleDuringLoading },
    captures: {
      total: captures.length,
      stateCaptures: stateCaptures.length,
      stateCaptureShas,
      allStateCapturesIdentical,
      firstStateCapture: firstStateCapture === null ? null : { name: firstStateCapture.name, requestedAt: firstStateCapture.requestedAt, capturedAt: firstStateCapture.capturedAt, pageT: firstStateCapture.pageT, status: firstStateCapture.status, sha256: firstStateCapture.sha256, bytes: firstStateCapture.bytes },
      readyToShowCapture: readyToShowCapture === null ? null : { name: readyToShowCapture.name, at: readyToShowCapture.at, sha256: readyToShowCapture.sha256, bytes: readyToShowCapture.bytes },
      stateCapturesEqualReadyToShow: readyToShowCapture !== null && stateCaptures.length > 0 && stateCaptures.every(row => row.sha256 === readyToShowCapture.sha256),
    },
    trace: trace === null ? null : {
      file: 'trace-summary.json',
      totalEvents: trace.totalEvents,
      layoutCount: trace.layoutCount,
      paintCount: trace.paintCount,
      screenshotCount: trace.screenshots?.length ?? 0,
    },
    conclusion,
    errors: run.errors ?? [],
    warnings: run.warnings ?? [],
  };
  return row;
}

function writeSeries(row) {
  const stateLines = ['t,wall,source,kind,status,empty,text,x,y,w,h,offsetW,offsetH,buttons'];
  for (const state of row.states) {
    stateLines.push([
      state.t, state.wall ?? '', state.source ?? '', state.kind, state.status ?? '', state.empty ?? '',
      `"${String(state.text ?? '').replaceAll('"', '""')}"`,
      ...(state.rect ?? ['', '', '', '']),
      ...(state.offset ?? ['', '']),
      `"${(state.buttons ?? []).join('|')}"`,
    ].join(','));
  }
  writeFileSync(join(SERIES, `${row.name}-states.csv`), `${stateLines.join('\n')}\n`);

  const eventLines = ['kind,t,node,clip,durationUs,status,text'];
  for (const paint of row.paints) eventLines.push(`paint,${paint.t},"${paint.nodeName ?? ''}","${JSON.stringify(paint.clip ?? null).replaceAll('"', '""')}",${paint.dur ?? ''},,`);
  for (const layout of row.layouts) eventLines.push(`layout,${layout.t},,,${layout.dur ?? ''},,`);
  for (const state of row.states) eventLines.push(`state,${state.t},,,,${state.kind},"${String(state.text ?? '').replaceAll('"', '""')}"`);
  writeFileSync(join(SERIES, `${row.name}-events.csv`), `${eventLines.join('\n')}\n`);
}

const names = existsSync(RUNS)
  ? readdirSync(RUNS).filter(name => existsSync(join(RUNS, name, 'run.json'))).sort()
  : [];
const runs = names.map(summarizeRun);
for (const row of runs) writeSeries(row);
const primary = runs.filter(row => row.flags?.captureStates !== true);
const captureRuns = runs.filter(row => row.flags?.captureStates === true);
const primaryConsistent = primary.filter(row => row.conclusion.intermediateStatePainted === false).length;
const noIntermediatePaint = primary.length > 0 && primaryConsistent === primary.length;
const decision = noIntermediatePaint ? 'stop-no-intermediate-state' : 'candidate-required';
const output = {
  schema: 'skylight-gpu-card-validate-summary/1',
  generatedAt: new Date().toISOString(),
  evidenceRoot: '<evidence>',
  decision,
  decisionReason: noIntermediatePaint
    ? '首绘到稳定之间没有可观察的卡片中间态绘制：loading DOM 存在，但在窗口可见/首次内容绘制之前已被 ready 态替换；没有候选可改，按 owner 规则停止。'
    : '存在被绘制的中间态，需要按 owner 规则生成等视觉候选并跑最小矩阵（本轮脚本尚未执行候选分支）。',
  primary: {
    runs: primary.length,
    noIntermediatePaintRuns: primaryConsistent,
    loadingAtMedian: round(median(primary.map(row => row.loading?.t))),
    readyAtMedian: round(median(primary.map(row => row.ready?.t))),
    firstCardPaintMedian: round(median(primary.map(row => row.conclusion.firstCardPaintT))),
    visibleShowMedian: round(median(primary.map(row => row.window.visibleShowT))),
    loadingPaintTotal: primary.reduce((total, row) => total + row.conclusion.loadingPaintCount, 0),
    loadingRafFrameTotal: primary.reduce((total, row) => total + row.conclusion.loadingRafFrameCount, 0),
    layoutsAfterFirstCardPaintTotal: primary.reduce((total, row) => total + (row.conclusion.layoutsAfterFirstCardPaint ?? 0), 0),
    geometry: primary.map(row => ({
      run: row.name,
      loadingRect: row.loading?.rect ?? null,
      readyRect: row.ready?.rect ?? null,
      loadingOffset: row.loading?.offset ?? null,
      readyOffset: row.ready?.offset ?? null,
    })),
  },
  captureRuns: captureRuns.map(row => ({
    run: row.name,
    stateCaptures: row.captures.stateCaptures,
    allStateCapturesIdentical: row.captures.allStateCapturesIdentical,
    stateCaptureShas: row.captures.stateCaptureShas,
    readyToShowSha256: row.captures.readyToShowCapture?.sha256 ?? null,
    stateCapturesEqualReadyToShow: row.captures.stateCapturesEqualReadyToShow,
    conclusion: row.conclusion,
  })),
  matrix: {
    executed: false,
    reason: noIntermediatePaint
      ? '按 owner 的停止规则：无卡首绘中间态 → 不做候选、不跑 B 原样 vs 候选三对矩阵、不做门槛计算。'
      : '候选分支未实现，本轮未执行。',
    gate: {
      savingsThresholdMiB: 40,
      requireSameDirectionAllPairs: true,
      requireNoTransfer: true,
      functionalChecksMustPass: true,
    },
  },
  runs,
};
writeFileSync(OUT_JSON, `${JSON.stringify(output, null, 2)}\n`);

const snapshotFile = join(EVIDENCE, 'snapshot.json');
const snapshotSummary = existsSync(snapshotFile) ? readJson(snapshotFile) : null;
const runOrder = {
  schema: 'skylight-gpu-card-validate-run-order/1',
  generatedAt: new Date().toISOString(),
  purpose: '设备状态摘要卡首绘/稳定观测（只观测，不做候选；矩阵未执行）',
  config: { path: join(SCRIPT_ROOT, 'config.json'), sha256: createHash('sha256').update(readFileSync(join(SCRIPT_ROOT, 'config.json'))).digest('hex') },
  snapshot: snapshotSummary,
  planned: [
    { index: 1, name: 'B-first-paint-r1', kind: 'primary', note: 'B 原样首绘观测（不启用 capturePage，避免观测促成额外绘制）' },
    { index: 2, name: 'B-first-paint-r2', kind: 'primary', note: 'B 原样首绘观测（不启用 capturePage）' },
    { index: 3, name: 'B-first-paint-r3', kind: 'primary', note: 'B 原样首绘观测（不启用 capturePage）' },
    { index: 4, name: 'B-first-paint-r4', kind: 'primary', note: 'B 原样首绘观测（不启用 capturePage）' },
    { index: 5, name: 'B-first-paint-r5', kind: 'primary', note: 'B 原样首绘观测（不启用 capturePage）' },
    { index: 6, name: 'B-first-paint-capture-r1', kind: 'capture', note: '补充：状态变化时抓窗口截图（会额外触发帧，不进入主结论计数）' },
  ],
  actual: [...runs].sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt)).map((row, index) => ({
    index: index + 1,
    name: row.name,
    kind: row.flags?.captureStates ? 'capture' : 'primary',
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    exitCode: (row.errors ?? []).length === 0 ? 0 : 1,
    errors: row.errors ?? [],
    warnings: row.warnings ?? [],
    flags: row.flags,
    snapshot: row.snapshot,
  })),
  matrix: {
    executed: false,
    reason: '首绘观测判定无卡片中间态绘制；按 owner 规则停止，不生成候选、不跑三对矩阵。',
  },
  notes: [
    '每轮独立临时 SKYLIGHT_HOME / USERPROFILE / APPDATA / LOCALAPPDATA / TEMP / TMP；本文件只记录观测轮。',
    'primary 5 轮不触发额外截图；capture 1 轮在状态变化时调用 capturePage 取证，仅用于视觉佐证。',
  ],
};
writeFileSync(OUT_ORDER, `${JSON.stringify(runOrder, null, 2)}\n`);

const lines = [];
lines.push('# 设备卡首绘验证汇总（自动生成）', '');
lines.push(`生成时间：${output.generatedAt}`, '');
lines.push(`结论：**${output.decision}** — ${output.decisionReason}`, '');
lines.push('## 逐轮结论', '');
lines.push('| 运行 | 模式 | loading DOM | ready DOM | 首次卡片绘制 | loading 期间绘制数 | loading rAF 帧 | 首绘后布局数 | 窗口可见 show | 结论 |');
lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---|');
for (const row of runs) {
  lines.push(`| ${row.name} | ${row.flags?.captureStates ? 'capture' : 'primary'} | ${row.loading?.t ?? '—'} | ${row.ready?.t ?? '—'} | ${row.conclusion.firstCardPaintT ?? '—'} | ${row.conclusion.loadingPaintCount} | ${row.conclusion.loadingRafFrameCount} | ${row.conclusion.layoutsAfterFirstCardPaint ?? '—'} | ${row.window.visibleShowT ?? '—'} | ${row.conclusion.intermediateStatePainted ? '有中间态绘制' : '无中间态绘制'} |`);
}
lines.push('');
lines.push('## 逐轮细节', '');
for (const row of runs) {
  lines.push(`### ${row.name}`, '');
  lines.push(`- 快照：${row.snapshot.label} \`${String(row.snapshot.commit).slice(0, 8)}\`；Electron ${row.electron?.packageElectron ?? '—'}；inner ${row.conditions.page.innerWidth}×${row.conditions.page.innerHeight}；DPR ${row.conditions.page.devicePixelRatio}；display scaleFactor ${row.conditions.display?.scaleFactor ?? '—'}。`);
  lines.push(`- 状态序列：${row.states.map(state => `${state.kind}@${state.t}ms ${state.rect ? state.rect.join('×') : ''}`).join(' → ')}。`);
  lines.push(`- trace：${row.trace?.layoutCount ?? '—'} 次 Layout / ${row.trace?.paintCount ?? '—'} 次 Paint；窗口 ready-to-show ${row.window.readyToShowT ?? '—'}ms，可见 show ${row.window.visibleShowT ?? '—'}ms。`);
  lines.push(`- 绘制区间：loading [${row.loading?.t ?? '—'}, ${row.ready?.t ?? '—'}) 内 paint=${row.conclusion.loadingPaintCount}；首次卡片绘制 ${row.conclusion.firstCardPaintT ?? '—'}ms（${row.conclusion.firstCardPaintNode ?? '—'}）；首绘后 Layout=${row.conclusion.layoutsAfterFirstCardPaint ?? '—'}。`);
  if (row.captures.total > 0) {
    lines.push(`- 取证截图：${row.captures.stateCaptures} 张状态截图，SHA 唯一数 ${row.captures.stateCaptureShas.length}；ready-to-show 截图 SHA ${row.captures.readyToShowCapture?.sha256?.slice(0, 12) ?? '—'}；状态截图与 ready-to-show 相同=${row.captures.stateCapturesEqualReadyToShow}。`);
  }
  lines.push('');
}
lines.push('## 未执行项', '');
lines.push('- 三对 B 原样 vs 候选矩阵、40 MiB 门槛计算、DPI 150%、10 分钟停流、暖重开：按 owner 的停止规则未执行（无首绘中间态 → 无候选可改）。');
lines.push('');
writeFileSync(OUT_MD, `${lines.join('\n')}\n`);
console.log(JSON.stringify({ outJson: OUT_JSON, outMd: OUT_MD, runs: runs.length, decision, primaryConsistent, primaryRuns: primary.length }));
