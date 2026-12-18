#!/usr/bin/env node
/**
 * R2 S13 资源采样模板（离线/隔离 Host）：
 * 未启用、空闲、trace、实验、close 后 60 秒五个状态；记录 Host/工具树 RSS、CPU、句柄、
 * 监听/订阅、缓冲与丢失。口径沿用 `scripts/debug-d1/resource-3state.mjs` 与
 * `scripts/runtime-perf/` 的进程树采样方法；只在临时隔离 HOME 启动假 OpenOCD 夹具 Host，
 * 不接真机、不启动真实 OpenOCD/COM19、不启动生产实例。
 *
 * 用法：node scripts/debug-five/resources-r2.mjs [--out <dir>] [--close-wait-ms 60000]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createHome, launchFixtureHost, removeHome, sleep, waitFor, ROOT, PROJECT, DEVICE,
  PROBE_REF, GRANT_ID,
} from './r2-host-harness.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const OUT = resolve(option('out', join(ROOT, 'deliverables', 'evidence', 'debug-five', 'rework-r2')));
const CLOSE_WAIT_MS = Number(option('close-wait-ms', 60_000));
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const nowIso = () => new Date().toISOString();
const round = (value, digits = 2) => (value === null || value === undefined ? null : Number(value.toFixed(digits)));

function windowsTree(rootPid) {
  const script = [
    `$root = ${Number(rootPid)}`,
    '$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId',
    '$children = @{}',
    'foreach ($p in $all) { $pp = [int]$p.ParentProcessId; if (-not $children.ContainsKey($pp)) { $children[$pp] = @() }; $children[$pp] += [int]$p.ProcessId }',
    '$ids = New-Object System.Collections.Generic.List[int]',
    '$queue = New-Object System.Collections.Generic.Queue[int]',
    '$queue.Enqueue($root)',
    'while ($queue.Count -gt 0) { $id = $queue.Dequeue(); $ids.Add($id); if ($children.ContainsKey($id)) { foreach ($c in $children[$id]) { $queue.Enqueue($c) } } }',
    '$rows = foreach ($id in $ids) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { [pscustomobject]@{ pid = $p.Id; name = $p.ProcessName; workingSet = $p.WorkingSet64; privateBytes = $p.PrivateMemorySize64; cpuSeconds = $p.TotalProcessorTime.TotalSeconds; handles = $p.HandleCount } } }',
    '@($rows) | ConvertTo-Json -Compress',
  ].join('\n');
  const text = execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
  }).trim();
  const parsed = text === '' ? [] : JSON.parse(text);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map((row) => ({
    pid: row.pid, name: row.name,
    workingSet: Number(row.workingSet) || 0, privateBytes: Number(row.privateBytes) || 0,
    cpuSeconds: Number(row.cpuSeconds) || 0, handles: Number(row.handles) || 0,
  }));
}

function linuxTree(rootPid) {
  const table = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,comm='], { encoding: 'utf8', timeout: 10_000 })
    .trim().split('\n').map((line) => line.trim().split(/\s+/, 4)).filter((parts) => parts.length >= 4)
    .map(([pid, ppid, rss, comm]) => ({ pid: Number(pid), ppid: Number(ppid), rssKb: Number(rss), name: comm }));
  const children = new Map();
  for (const row of table) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row.pid);
  }
  const ids = [];
  const queue = [Number(rootPid)];
  while (queue.length > 0) {
    const id = queue.shift();
    ids.push(id);
    for (const child of children.get(id) ?? []) queue.push(child);
  }
  return ids.map((id) => {
    const row = table.find((entry) => entry.pid === id);
    let cpuSeconds = 0;
    try {
      const stat = execFileSync('ps', ['-o', 'time=', '-p', String(id)], { encoding: 'utf8', timeout: 3000 }).trim();
      const parts = stat.split(':').map(Number);
      cpuSeconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : 0;
    } catch { cpuSeconds = 0; }
    let handles = 0;
    try { handles = readdirSync(`/proc/${id}/fd`).length; } catch { handles = 0; }
    return {
      pid: id, name: row?.name ?? 'unknown',
      workingSet: (row?.rssKb ?? 0) * 1024, privateBytes: (row?.rssKb ?? 0) * 1024,
      cpuSeconds, handles,
    };
  });
}

function sampleTree(rootPid) {
  const rows = process.platform === 'win32' ? windowsTree(rootPid) : linuxTree(rootPid);
  return {
    at: Date.now(),
    atIso: nowIso(),
    processes: rows.length,
    workingSetBytes: rows.reduce((total, row) => total + row.workingSet, 0),
    privateBytes: rows.reduce((total, row) => total + row.privateBytes, 0),
    cpuSeconds: round(rows.reduce((total, row) => total + row.cpuSeconds, 0), 3),
    handles: rows.reduce((total, row) => total + row.handles, 0),
    rows,
  };
}

function readStats(home) {
  const file = join(home, 'host-stats.json');
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

async function sampleState(rootPid, home, name, { count = 3, intervalMs = 200 } = {}) {
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    samples.push(sampleTree(rootPid));
    if (index < count - 1) await sleep(intervalMs);
  }
  const first = samples[0];
  const last = samples[samples.length - 1];
  const seconds = (last.at - first.at) / 1000;
  const tree = {
    processes: Math.max(...samples.map((sample) => sample.processes)),
    workingSetBytes: Math.round(samples.reduce((sum, sample) => sum + sample.workingSetBytes, 0) / samples.length),
    peakWorkingSetBytes: Math.max(...samples.map((sample) => sample.workingSetBytes)),
    privateBytes: Math.round(samples.reduce((sum, sample) => sum + sample.privateBytes, 0) / samples.length),
    handles: Math.max(...samples.map((sample) => sample.handles)),
    cpuSeconds: last.cpuSeconds,
    cpuPercent: seconds > 0 ? round(((last.cpuSeconds - first.cpuSeconds) / seconds) * 100, 2) : null,
    rows: last.rows,
  };
  const payload = readStats(home);
  const stats = payload?.stats ?? null;
  const runtimeActiveHandles = Number.isInteger(payload?.runtimeActiveHandles) ? payload.runtimeActiveHandles : null;
  const service = stats === null ? null : {
    ...stats,
    listeners: runtimeActiveHandles ?? 0,
    subscriptions: stats.subscriptions ?? 0,
    buffers: stats.buffers ?? { traces: stats.traceBytes ?? 0, experiments: stats.experimentBytes ?? 0, plans: stats.planBytes ?? 0, total: stats.historyBytes ?? 0 },
    loss: {},
  };
  return { state: name, at: nowIso(), samples, tree, service };
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const rows = [];
  const extra = {};

  // 1) 未启用（隔离门关闭的 Host）：不构造适配器，无调试子进程。
  const disabledHome = await createHome('skylight-r2-res-disabled-');
  const disabledHost = await launchFixtureHost(disabledHome, {
    R2_FIXTURE_DISABLED: '1', R2_HOST_STATS_FILE: join(disabledHome, 'host-stats.json'),
  });
  try {
    const token = await disabledHost.registerMcp();
    const probes = await disabledHost.mcp(token, 'debug_session', { project: PROJECT, action: 'probes' });
    await sleep(250);
    const sample = await sampleState(disabledHost.discovery.pid, disabledHome, 'disabled');
    sample.details = {
      probesOk: probes.ok === true,
      probesStartedOpenOcd: probes.ok === true ? probes.value.startedOpenOcd === false : null,
      probesOpenedSerial: probes.ok === true ? probes.value.openedSerial === false : null,
      enabled: sample.service?.enabled ?? null,
      gate: sample.service?.gate ?? null,
    };
    sample.service.loss = { sourceLost: 'unknown', note: 'no active trace/experiment while disabled' };
    rows.push(sample);
  } finally {
    await disabledHost.stop();
    await removeHome(disabledHome);
  }

  // 2) 正常隔离 Host：空闲 → trace → 实验 →（带自有 bp/wp）close → close 后 60s。
  const home = await createHome('skylight-r2-res-');
  const statsFile = join(home, 'host-stats.json');
  const host = await launchFixtureHost(home, {
    R2_ENABLE_FAKE_SERIAL: '1', R2_FAKE_SERIAL_MS: '1000', R2_FAKE_SERIAL_TEXT: 'RX ready',
    R2_HOST_STATS_FILE: statsFile,
  });
  try {
    const token = await host.registerMcp();
    const open = await host.mcp(token, 'debug_session', {
      project: PROJECT, action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF,
      profileRef: 'esp32s3', requestId: 'res-open', grantRef: GRANT_ID,
    }, { operationId: 'op-res-open' });
    if (open.ok !== true) throw new Error(`open failed: ${JSON.stringify(open.error)}`);
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    await sleep(700);
    const idle = await sampleState(host.discovery.pid, home, 'idle');
    idle.details = { sessionId, generation, openOk: true };
    idle.service.loss = { sourceLost: 'unknown', filtered: 0, lateEvents: 0 };
    rows.push(idle);

    const traceStart = await host.mcp(token, 'debug_trace', {
      project: PROJECT, action: 'start', sessionId, generation, requestId: 'res-trace-start',
      source: 'serial_event', streamRef: 'serial-1', filter: { contains: 'RX ready' },
      durationMs: 600_000, maxEvents: 4096, grantRef: GRANT_ID,
    }, { operationId: 'op-res-trace' });
    if (traceStart.ok !== true) throw new Error(`trace start failed: ${JSON.stringify(traceStart.error)}`);
    await sleep(2300);
    const traceStatus = await host.mcp(token, 'debug_trace', { project: PROJECT, action: 'status', traceId: traceStart.value.traceId });
    const traceSample = await sampleState(host.discovery.pid, home, 'trace');
    traceSample.details = { traceId: traceStart.value.traceId, status: traceStatus.ok ? traceStatus.value : traceStatus.error };
    traceSample.service.loss = traceStatus.ok === true ? traceStatus.value.lost : { error: traceStatus.error };
    rows.push(traceSample);
    await host.mcp(token, 'debug_trace', { project: PROJECT, action: 'stop', traceId: traceStart.value.traceId }, { operationId: 'op-res-trace-stop' });

    const plan = await host.mcp(token, 'debug_experiment', {
      project: PROJECT, action: 'plan', sessionId, generation,
      trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX ready', gapThresholdMs: 30_000 },
      collect: [{ kind: 'event_interval_ms' }],
      compare: { metric: 'event_interval_ms', op: 'gt', threshold: 10_000 },
      repeat: 100, timeoutMs: 600_000, onGap: 'invalidate',
    });
    if (plan.ok !== true) throw new Error(`plan failed: ${JSON.stringify(plan.error)}`);
    const expStart = await host.mcp(token, 'debug_experiment', {
      project: PROJECT, action: 'start', planId: plan.value.planId, sessionId, generation,
      requestId: 'res-exp-start', grantRef: GRANT_ID,
    }, { operationId: 'op-res-exp' });
    if (expStart.ok !== true) throw new Error(`experiment start failed: ${JSON.stringify(expStart.error)}`);
    await sleep(2300);
    const expStatus = await host.mcp(token, 'debug_experiment', { project: PROJECT, action: 'status', planId: plan.value.planId });
    const expSample = await sampleState(host.discovery.pid, home, 'experiment');
    expSample.details = { experimentId: expStart.value.experimentId, status: expStatus.ok ? expStatus.value : expStatus.error };
    expSample.service.loss = expStatus.ok === true
      ? {
        duplicates: expStatus.value.progress?.duplicates ?? 0,
        filtered: expStatus.value.progress?.filtered ?? 0,
        lateEvents: expStatus.value.progress?.lateEvents ?? 0,
        invalidSamples: expStatus.value.progress?.invalidSamples ?? 0,
        sourceLost: expStatus.value.result?.error ?? 'unknown',
      }
      : { error: expStatus.error };
    rows.push(expSample);

    // close 带未移除自有 bp/wp 的离线清理证据（R1 已覆盖失败路径，这里采样成功清理）。
    const bp = await host.mcp(token, 'debug_control', {
      project: PROJECT, action: 'breakpoint_set', sessionId, generation, requestId: 'res-bp',
      address: '0x42000000', length: 4, type: 'hw', grantRef: GRANT_ID,
    }, { operationId: 'op-res-bp' });
    const wp = await host.mcp(token, 'debug_control', {
      project: PROJECT, action: 'watchpoint_set', sessionId, generation, requestId: 'res-wp',
      address: '0x3fc88000', length: 4, access: 'w', grantRef: GRANT_ID,
    }, { operationId: 'op-res-wp' });
    const close = await host.mcp(token, 'debug_session', {
      project: PROJECT, action: 'close', sessionId, generation, reason: 'r2-resource',
    }, { operationId: 'op-res-close' });
    extra.closeOwnedBreakpoints = {
      offlineEvidence: 'rework-r1 tests + rework-r2',
      breakpointSetOk: bp.ok === true,
      watchpointSetOk: wp.ok === true,
      closeOk: close.ok === true,
      cleanup: close.ok === true
        ? {
          debugRegisterCleanup: close.value.cleanup?.debugRegisterCleanup ?? null,
          breakpointsRemoved: close.value.cleanup?.breakpointsRemoved ?? [],
          watchpointsRemoved: close.value.cleanup?.watchpointsRemoved ?? [],
          subscriptionsReleased: close.value.cleanup?.subscriptionsReleased ?? null,
          experimentsCancelled: close.value.cleanup?.experimentsCancelled ?? [],
          tracesStopped: close.value.cleanup?.tracesStopped ?? [],
          finalStateUnknown: close.value.finalStateUnknown ?? null,
          adapterClosed: close.value.cleanup?.adapterClosed ?? null,
        }
        : { error: close.error },
    };

    const closeWaitStarted = Date.now();
    await sleep(Math.max(0, CLOSE_WAIT_MS));
    const closeSample = await sampleState(host.discovery.pid, home, 'close+60s');
    closeSample.details = {
      closeOk: close.ok === true,
      waitedMs: Date.now() - closeWaitStarted,
      closeSummary: close.ok === true ? {
        breakpointsRemoved: close.value.cleanup?.breakpointsRemoved ?? [],
        watchpointsRemoved: close.value.cleanup?.watchpointsRemoved ?? [],
        debugRegisterCleanup: close.value.cleanup?.debugRegisterCleanup ?? null,
        subscriptionsReleased: close.value.cleanup?.subscriptionsReleased ?? null,
      } : close.error,
    };
    closeSample.service.loss = { sourceLost: 'unknown', filtered: 0, lateEvents: 0, duplicates: 0 };
    rows.push(closeSample);

    const stopped = await host.stop();
    extra.hostStop = stopped;
  } finally {
    await removeHome(home);
  }

  const report = {
    schema: 'skylight-debug-five-resources-r2/1',
    generatedAt: nowIso(),
    scope: 'offline-isolated-host-fake-openocd',
    environment: {
      platform: process.platform,
      node: process.version,
      hostPidSampling: 'process tree rooted at Host pid (node + fake OpenOCD child)',
      samplingMethod: 'scripts/debug-d1/resource-3state.mjs + scripts/runtime-perf tree sampling',
    },
    closeWaitMs: CLOSE_WAIT_MS,
    rows: rows.map((row) => ({ ...row, hostTree: row.tree, toolTree: row.tree })),
    samples: rows.map((row) => ({ ...row, hostTree: row.tree, toolTree: row.tree })),
    closeOwnedBreakpoints: extra.closeOwnedBreakpoints ?? null,
    realHardwareClose60s: {
      status: 'unverified',
      reason: '本单元只离线隔离 Host/假 OpenOCD；真实 S3 60 秒资源模板与带残留 bp/wp 的真实硬件核验未运行',
    },
    realS3ResidualBreakpoints: 'unknown',
  };
  await writeFile(join(OUT, 'resources.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`RESOURCES ${join(OUT, 'resources.json')} states=${rows.map((row) => `${row.state}:${row.tree.processes}p/${Math.round(row.tree.workingSetBytes / 1048576)}MiB`).join(' ')}`);
  console.log(`SERVICE ${JSON.stringify(rows.map((row) => ({ state: row.state, timers: row.service?.activeTimers, subs: row.service?.subscriptions, bytes: row.service?.historyBytes, handles: row.service?.listeners, processes: row.tree.processes })))}`);
}

await main();
