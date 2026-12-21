#!/usr/bin/env node
/**
 * D3：调试模块的三态资源测量（未用 / 已用 / 关闭后 60 秒），并补一个默认关闭的对照态。
 *
 * 口径沿用 `scripts/runtime-perf/` 的方法：固定环境、逐样本原始数据、中位/范围、
 * 证据包 SHA256 清单（由 `scripts/runtime-perf/manifest.mjs` 生成），不改原六场景
 * 计时口径、不改原套件。这里只测 Host 整棵进程树（模拟后端在 Host 进程内，不拉
 * 真实工具进程）；真实 OpenOCD/GPU 整树不在无板环境测量。
 *
 * 用法（Windows 口径，推荐）：
 *   "C:\Program Files\nodejs\node.exe" scripts/debug-d1/resource-3state.mjs
 * 只跑 Host 时 Linux 也可（进程树用 ps）：
 *   node scripts/debug-d1/resource-3state.mjs
 */

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = resolve(ROOT, 'deliverables', 'evidence', 'debug-d1');
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const nowIso = () => new Date().toISOString();
const median = (values) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const round = (value, digits = 2) => (value === null ? null : Number(value.toFixed(digits)));

async function waitFor(predicate, label, timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function discover(directory) {
  const entries = await readdir(directory).catch(() => []);
  const name = entries.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name === undefined) return null;
  const parsed = JSON.parse(await readFile(join(directory, name), 'utf8'));
  return typeof parsed?.url === 'string' ? { url: parsed.url, token: parsed.token, pid: parsed.pid } : null;
}

function hostEnv(home, { enabled }) {
  const env = {
    ...process.env,
    SKYLIGHT_HOME: home,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'localappdata'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
  if (enabled) env.SKYLIGHT_DEBUG_SIM = '1';
  else delete env.SKYLIGHT_DEBUG_SIM;
  return env;
}

async function startHost(home, options) {
  for (const name of ['tmp', 'appdata', 'localappdata']) await mkdir(join(home, name), { recursive: true });
  const child = spawn(process.execPath, [join(ROOT, 'app', 'main.mjs'), '--shell=never'], {
    cwd: ROOT,
    env: hostEnv(home, options),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-64 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-64 * 1024); });
  const discovery = await waitFor(() => discover(join(home, 'skylight')), 'host discovery').catch((error) => {
    throw new Error(`${error.message}\nhost stderr: ${logs.stderr}`);
  });
  await waitFor(async () => {
    try {
      return (await fetch(`${discovery.url}/health`)).ok;
    } catch {
      return false;
    }
  }, 'host /health');
  return { child, logs, discovery };
}

async function stopHost(host) {
  try {
    await fetch(`${host.discovery.url}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-skylight-token': host.discovery.token },
      body: JSON.stringify({ action: 'host.shutdown', params: {}, client: { kind: 'shell', pid: process.pid } }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // 关闭失败也回收自己 spawn 的进程。
  }
  if (host.child.exitCode !== null) return host.child.exitCode;
  const result = await Promise.race([
    new Promise((done) => host.child.once('exit', (code) => done(code))),
    sleep(10_000).then(() => 'timeout'),
  ]);
  if (result === 'timeout') {
    host.child.kill('SIGKILL');
    await new Promise((done) => host.child.once('exit', done));
  }
  return result;
}

async function rpc(host, body, { operationId = null } = {}) {
  const headers = { 'content-type': 'application/json', 'x-skylight-token': host.discovery.token };
  if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
  const response = await fetch(`${host.discovery.url}/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, client: { kind: 'shell', pid: process.pid } }),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, body: await response.json() };
}

/* ─────────────────────────── 进程树采样 ─────────────────────────── */

const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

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
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  }).trim();
  const parsed = text === '' ? [] : JSON.parse(text);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map((row) => ({
    pid: row.pid,
    name: row.name,
    workingSet: Number(row.workingSet) || 0,
    privateBytes: Number(row.privateBytes) || 0,
    cpuSeconds: Number(row.cpuSeconds) || 0,
    handles: Number(row.handles) || 0,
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
    } catch {
      cpuSeconds = 0;
    }
    return {
      pid: id,
      name: row?.name ?? 'unknown',
      workingSet: (row?.rssKb ?? 0) * 1024,
      privateBytes: (row?.rssKb ?? 0) * 1024,
      cpuSeconds,
      handles: 0,
    };
  });
}

function sampleTree(rootPid) {
  const rows = process.platform === 'win32' ? windowsTree(rootPid) : linuxTree(rootPid);
  return {
    at: Date.now(),
    atIso: nowIso(),
    processes: rows.length,
    workingSet: rows.reduce((total, row) => total + row.workingSet, 0),
    privateBytes: rows.reduce((total, row) => total + row.privateBytes, 0),
    cpuSeconds: rows.reduce((total, row) => total + row.cpuSeconds, 0),
    rows,
  };
}

async function sampleState(host, name, { count = 5, intervalMs = 500 } = {}) {
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    samples.push(sampleTree(host.discovery.pid));
    if (index < count - 1) await sleep(intervalMs);
  }
  const first = samples[0];
  const last = samples.at(-1);
  const wallSeconds = Math.max(0.001, (last.at - first.at) / 1000);
  return {
    name,
    samples,
    summary: {
      processes: { median: median(samples.map((row) => row.processes)), max: Math.max(...samples.map((row) => row.processes)) },
      workingSetBytes: {
        median: round(median(samples.map((row) => row.workingSet)), 0),
        min: Math.min(...samples.map((row) => row.workingSet)),
        max: Math.max(...samples.map((row) => row.workingSet)),
      },
      privateBytes: {
        median: round(median(samples.map((row) => row.privateBytes)), 0),
        min: Math.min(...samples.map((row) => row.privateBytes)),
        max: Math.max(...samples.map((row) => row.privateBytes)),
      },
      cpuCorePercent: round(((last.cpuSeconds - first.cpuSeconds) / wallSeconds) * 100, 2),
    },
  };
}

async function debugStats(host) {
  const result = await rpc(host, { action: 'sim.debug', params: { command: 'stats', projectKey: 'debug-d1' } });
  return result.body?.value ?? null;
}

async function runEnabled(home, evidence) {
  const host = await startHost(home, { enabled: true });
  evidence.host = { pid: host.discovery.pid, url: host.discovery.url, skylightHome: home };
  try {
    await sleep(2000);
    evidence.unused = await sampleState(host, 'unused');
    evidence.unused.stats = await debugStats(host);
    evidence.unused.devices = (await rpc(host, { action: 'devices.list', params: {} })).body?.value?.devices?.length ?? null;

    const opened = await rpc(host, { action: 'sim.debug', params: { command: 'open', projectKey: 'debug-d1', deviceId: 'sim-board-1' } });
    if (opened.body?.ok !== true) throw new Error(`open failed: ${JSON.stringify(opened.body)}`);
    const runPromise = rpc(host, {
      action: 'sim.debug',
      params: { command: 'run', projectKey: 'debug-d1', deviceId: 'sim-board-1', steps: 32, intervalMs: 1000 },
    }, { operationId: 'op-d3-used' });
    await waitFor(async () => {
      const state = await rpc(host, { action: 'sim.debug', params: { command: 'state', projectKey: 'debug-d1', deviceId: 'sim-board-1' } });
      return state.body?.value?.summary?.command?.state === 'running';
    }, 'used-state running command', 5000);
    evidence.used = await sampleState(host, 'used');
    evidence.used.stats = await debugStats(host);
    await rpc(host, { action: 'sim.debug', params: { command: 'cancel', projectKey: 'debug-d1', deviceId: 'sim-board-1' } });
    await runPromise;
    await rpc(host, { action: 'sim.debug', params: { command: 'close', projectKey: 'debug-d1', deviceId: 'sim-board-1' } });

    await sleep(60_000);
    evidence.closed60s = await sampleState(host, 'closed-60s');
    evidence.closed60s.stats = await debugStats(host);
    evidence.closed60s.devices = (await rpc(host, { action: 'devices.list', params: {} })).body?.value?.devices?.length ?? null;
    evidence.hostLogs = host.logs;
  } finally {
    evidence.hostExit = await stopHost(host);
  }
}

async function runDisabled(home, evidence) {
  const host = await startHost(home, { enabled: false });
  try {
    await sleep(2000);
    evidence.disabled = await sampleState(host, 'disabled');
    evidence.disabled.stats = await debugStats(host);
    evidence.disabledHostLogs = host.logs;
  } finally {
    evidence.disabledHostExit = await stopHost(host);
  }
}

function compare(base, other) {
  const delta = (key) => (base?.summary?.[key]?.median === null || other?.summary?.[key]?.median === null
    ? null
    : other.summary[key].median - base.summary[key].median);
  return {
    workingSetDeltaBytes: delta('workingSetBytes'),
    privateBytesDelta: delta('privateBytes'),
    processDelta: (other?.summary?.processes?.median ?? null) === null || (base?.summary?.processes?.median ?? null) === null
      ? null
      : other.summary.processes.median - base.summary.processes.median,
    cpuCorePercentDelta: other?.summary?.cpuCorePercent === null || base?.summary?.cpuCorePercent === null
      ? null
      : round(other.summary.cpuCorePercent - base.summary.cpuCorePercent, 2),
  };
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const homeEnabled = await mkdtemp(join(tmpdir(), 'skylight-debug-d3-enabled-'));
  const homeDisabled = await mkdtemp(join(tmpdir(), 'skylight-debug-d3-disabled-'));
  const evidence = {
    schema: 'skylight-debug-d1-resource-3state/1',
    generatedAt: nowIso(),
    platform: process.platform,
    node: process.version,
    workspace: ROOT,
    method: {
      states: ['disabled', 'unused', 'used', 'closed-60s'],
      samplesPerState: 5,
      sampleIntervalMs: 500,
      closeWaitMs: 60_000,
      tree: 'Host 进程及其后代（模拟后端在 Host 进程内，无外部工具进程）',
      metrics: ['processes', 'workingSetBytes', 'privateBytes', 'cpuCorePercent'],
      originalRuntimePerfSixScenesUntouched: true,
      gpuAndDomNotMeasured: '本批次不新增调试 DOM、不改 client-src；窗口只复用既有设备摘要（见 d1-e2e.json / window-device-summary.png）。',
    },
    simulatedOnly: true,
    realToolProcessVerified: false,
  };
  try {
    await runEnabled(homeEnabled, evidence);
    await runDisabled(homeDisabled, evidence);
    evidence.comparisons = {
      unusedVsDisabled: compare(evidence.disabled, evidence.unused),
      usedVsUnused: compare(evidence.unused, evidence.used),
      closed60sVsUnused: compare(evidence.unused, evidence.closed60s),
      closed60sVsDisabled: compare(evidence.disabled, evidence.closed60s),
    };
    evidence.verdict = {
      defaultOffZeroRuntime: evidence.disabled?.stats?.sessions === 0
        && evidence.disabled?.stats?.timers === 0
        && evidence.disabled?.stats?.processes === 0,
      closeReleasesRuntime: evidence.closed60s?.stats?.sessions === 0
        && evidence.closed60s?.stats?.timers === 0
        && evidence.closed60s?.stats?.listeners === 0
        && evidence.closed60s?.stats?.processes === 0,
      processCountBackToBaseline: evidence.closed60s?.summary?.processes?.median === evidence.unused?.summary?.processes?.median,
      note: '模拟通过；真实 OpenOCD 进程/内存预算未验。',
    };
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
  } finally {
    evidence.finishedAt = nowIso();
    const file = join(OUT, 'resource-3state.json');
    await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`);
    await rm(homeEnabled, { recursive: true, force: true });
    await rm(homeDisabled, { recursive: true, force: true });
    try {
      execFileSync(process.execPath, [
        join(ROOT, 'scripts', 'runtime-perf', 'manifest.mjs'),
        '--evidence', OUT,
        '--output', join(OUT, 'sha256-manifest.json'),
      ], { cwd: ROOT, timeout: 60_000, windowsHide: true });
    } catch (error) {
      evidence.manifestError = error instanceof Error ? error.message : String(error);
    }
    console.log(JSON.stringify({ ok: evidence.error === undefined, file, verdict: evidence.verdict }));
    process.exitCode = evidence.error === undefined ? 0 : 1;
  }
}

await main();
