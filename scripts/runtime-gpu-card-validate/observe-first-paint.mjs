#!/usr/bin/env node
// 首绘/稳定观测：在隔离快照上启动真实 Host + 壳，记录设备状态卡从首绘到稳定之间的
// DOM 状态序列、卡片几何、rAF 帧、paint / layout-shift / longtask 与 CDP 布局/绘制事件。
// 只观测，不改产品代码，不注入 DOM 文本；可与 runtime-gpu-diagnose/run.mjs 共用同一隔离口径。
import { fork, spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir, cpus, totalmem, release } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import net from 'node:net';
import http from 'node:http';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));

function option(name, fallback = null) {
  const argv = process.argv.slice(2);
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
}
function flag(name) {
  return process.argv.slice(2).includes(`--${name}`);
}

const CONFIG_PATH = resolve(option('config', join(SCRIPT_ROOT, 'config.json')));
const CONFIG = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
const RUNTIME_PERF = resolve(option('runtime-perf', join(SCRIPT_ROOT, '..', 'runtime-perf')));
const FIXTURE = join(RUNTIME_PERF, 'fixture.mjs');
const SNAPSHOT = resolve(option('snapshot', ''));
const OUT = resolve(option('out', ''));
const IDLE_MS = Number(option('idle-ms', '6000'));
const EARLY_SCRIPT = join(SCRIPT_ROOT, 'early-observe.js');
const EARLY_PRELOAD = join(SCRIPT_ROOT, 'early-observe-preload.mjs');
const CAPTURES = !flag('no-captures');
const SHELL_PROBE = join(SCRIPT_ROOT, 'shell-probe.mjs');
const ELECTRON = option('electron', process.env.GPU_CARD_ELECTRON || require('electron'));
assert.ok(SNAPSHOT !== '' && existsSync(join(SNAPSHOT, '.baseline-source.json')), '--snapshot required');
assert.ok(OUT !== '', '--out required');
assert.ok(existsSync(FIXTURE), `fixture missing: ${FIXTURE}`);
assert.ok(existsSync(join(SNAPSHOT, 'variant.json')) || true, 'variant optional');

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
const nowIso = () => new Date().toISOString();
const marker = JSON.parse(readFileSync(join(SNAPSHOT, '.baseline-source.json'), 'utf8'));
const versionMarker = JSON.parse(readFileSync(join(SNAPSHOT, 'version-marker.json'), 'utf8'));
const variantInfo = existsSync(join(SNAPSHOT, 'variant.json')) ? JSON.parse(readFileSync(join(SNAPSHOT, 'variant.json'), 'utf8')) : null;
const PROJECT = CONFIG.project;
const LABEL = marker.label;
const RUN_TAG = option('run-name', `${LABEL}-first-paint`);

mkdirSync(OUT, { recursive: true });
const runDir = join(OUT, RUN_TAG);
assert.ok(!existsSync(runDir), `output already exists: ${runDir}`);
mkdirSync(runDir, { recursive: true });

const home = mkdtempSync(join(tmpdir(), `skylight-retest-round-gpu-card-validate-observe-${LABEL}-`));
assert.ok(/skylight-retest-round-gpu-card-validate-/.test(home), `home prefix mismatch: ${home}`);
const env = {
  ...process.env,
  RETEST_SNAPSHOT_ROOT: SNAPSHOT,
  RETEST_CONFIG_PATH: CONFIG_PATH,
  RETEST_EXPECT_LABEL: marker.label,
  RETEST_EXPECT_COMMIT: marker.commit,
  RETEST_EXPECT_TREE: marker.tree,
  RETEST_EXPECT_ARCHIVE_SHA256: marker.archiveSha256,
  BASELINE_SOURCE_ROOT: SNAPSHOT,
  SKYLIGHT_HOME: home,
  SKYLIGHT_ALLOWED_PROJECTS: PROJECT,
  IO_WORKBENCH_HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'roaming'),
  LOCALAPPDATA: join(home, 'local'),
  TEMP: home,
  TMP: home,
};
for (const name of ['ELECTRON_RUN_AS_NODE', 'SKYLIGHT_SHELL_NO_AUTOSTART', 'DSH_SERIAL_RAW_ENABLED', 'DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION', 'SKYLIGHT_SERIAL_RAW_ENABLED', 'SKYLIGHT_SERIAL_RAW_MAX_BYTES_PER_SESSION']) {
  delete env[name];
}
if (process.env.DSH_HOST_DIRECTORY) delete env.DSH_HOST_DIRECTORY;

const run = {
  schema: 'skylight-gpu-card-first-paint-run/1',
  runTag: RUN_TAG,
  startedAt: nowIso(),
  finishedAt: null,
  config: { path: CONFIG_PATH, sha256: sha256(readFileSync(CONFIG_PATH)) },
  snapshot: {
    path: SNAPSHOT,
    label: marker.label,
    commit: marker.commit,
    tree: marker.tree,
    archiveSha256: marker.archiveSha256,
    packageVersion: versionMarker.packageVersion ?? null,
    variant: variantInfo,
    clientJsSha256: sha256(readFileSync(join(SNAPSHOT, 'client.js'))),
    windowHtmlSha256: sha256(readFileSync(join(SNAPSHOT, 'shell/window.html'))),
  },
  electron: { exe: ELECTRON, packageElectron: readElectronVersion() },
  environment: collectEnvironment(),
  home,
  phases: [],
  observation: null,
  trace: null,
  page: null,
  errors: [],
  warnings: [],
};

function readElectronVersion() {
  try {
    const pkg = join(dirname(ELECTRON), '..', 'package.json');
    return JSON.parse(readFileSync(pkg, 'utf8')).version ?? null;
  } catch { return null; }
}
function collectEnvironment() {
  const psCode = `$os=Get-CimInstance Win32_OperatingSystem; $cs=Get-CimInstance Win32_ComputerSystem; $cpu=Get-CimInstance Win32_Processor | Select-Object -First 1; $disp=@(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,AdapterRAM,VideoModeDescription); @{os=@{caption=$os.Caption;version=$os.Version;build=$os.BuildNumber};computer=@{manufacturer=$cs.Manufacturer;model=$cs.Model;memoryBytes=[int64]$cs.TotalPhysicalMemory};cpu=@{name=$cpu.Name;cores=$cpu.NumberOfCores;logical=$cpu.NumberOfLogicalProcessors};gpu=$disp} | ConvertTo-Json -Depth 5 -Compress`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${psCode}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 }).trim();
    return { capturedAt: nowIso(), os: JSON.parse(out), node: process.version, platform: process.platform, arch: process.arch, cpus: cpus().length, totalmem: totalmem(), release: release(), controllerPid: process.pid };
  } catch (error) {
    return { capturedAt: nowIso(), error: String(error), node: process.version, platform: process.platform, arch: process.arch };
  }
}
function phase(name, note = '', extra = {}) {
  const item = { name, note, at: Date.now(), atIso: nowIso(), ...extra };
  run.phases.push(item);
  return item;
}
function timed(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`${label} timeout`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}
async function freePort() {
  const server = net.createServer();
  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const port = server.address().port;
  await new Promise(resolvePromise => server.close(resolvePromise));
  return port;
}
async function connectWs(wsUrl, { enablePage = true } = {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolvePromise, reject) => { ws.once('open', resolvePromise); ws.once('error', reject); });
  let sequence = 0;
  const pending = new Map();
  const events = [];
  ws.on('message', buffer => {
    const message = JSON.parse(buffer);
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method) {
      events.push({ at: Date.now(), method: message.method, params: message.params });
      if (events.length > 2000000) events.splice(0, 500000);
    }
  });
  const send = async (method, params = {}) => {
    const id = ++sequence;
    const reply = new Promise(resolvePromise => pending.set(id, resolvePromise));
    ws.send(JSON.stringify({ id, method, params }));
    const message = await timed(reply, 60000, `CDP ${method}`);
    if (message.error) throw Error(`CDP ${method}: ${JSON.stringify(message.error)}`);
    return message.result ?? {};
  };
  if (enablePage) {
    try { await send('Page.enable'); } catch {}
    try { await send('Runtime.enable'); } catch {}
  }
  return {
    close: () => ws.close(),
    events,
    send,
    evaluate: async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result?.value;
    },
  };
}
async function pageCdp(port) {
  for (let i = 0; i < 300; i++) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json`).then(response => response.json());
      const page = pages.find(row => row.type === 'page');
      if (page) return { port, ...(await connectWs(page.webSocketDebuggerUrl)) };
    } catch {}
    await sleep(100);
  }
  throw Error('CDP page timeout');
}
async function browserCdp(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const version = await fetch(`http://127.0.0.1:${port}/json/version`).then(response => response.json());
      if (version.webSocketDebuggerUrl) return await connectWs(version.webSocketDebuggerUrl, { enablePage: false });
    } catch {}
    await sleep(50);
  }
  throw Error('browser CDP timeout');
}

let host = null;
let hostExit = null;
let discovery = null;
let shell = null;
let shellPid = null;
let debug = null;
let browser = null;
let tracing = false;

function control(command, args = {}) {
  return new Promise((resolvePromise, reject) => {
    const id = Date.now() % 1e9 + Math.floor(Math.random() * 1e6);
    const timer = setTimeout(() => reject(Error(`fixture command timeout: ${command}`)), 120000);
    const handler = message => {
      if (message.event) return;
      if (message.id !== id) return;
      clearTimeout(timer);
      host.off('message', handler);
      if (message.error) reject(Error(message.error));
      else resolvePromise(message.value);
    };
    host.on('message', handler);
    host.send({ id, command, ...args });
  });
}
function processGone(pid) {
  if (!Number.isInteger(pid)) return true;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `@(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Count`], { encoding: 'utf8', windowsHide: true }).trim();
    return Number(out) === 0;
  } catch { return true; }
}
async function waitGone(pid, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (processGone(pid)) return { gone: true, waitedMs: Date.now() - started };
    await sleep(100);
  }
  return { gone: processGone(pid), waitedMs: Date.now() - started };
}
function killTree(pid) {
  if (!Number.isInteger(pid)) return null;
  try { execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); return { ok: true }; }
  catch (error) { return { ok: false, error: error.message }; }
}

async function startHost() {
  host = fork(FIXTURE, [], {
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    execPath: ELECTRON,
    execArgv: [],
    cwd: SNAPSHOT,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  host.stderr.on('data', chunk => { if (stderr.length < 200000) stderr += chunk.toString('utf8'); });
  hostExit = new Promise(resolvePromise => host.once('exit', (code, signal) => resolvePromise({ code, signal, at: Date.now() })));
  discovery = await timed(new Promise((resolvePromise, reject) => {
    host.on('message', message => { if (message.ready) resolvePromise(message); });
    host.once('exit', code => reject(Error(`fixture exited ${code}: ${stderr.slice(-500)}`)));
  }), 60000, 'Host ready');
  phase('host-ready', 'Host fixture ready', { hostPid: discovery.pid });
}

async function startShell() {
  const debugPort = await freePort();
  const factsPort = await freePort();
  const userData = join(home, 'ud');
  const child = spawn(ELECTRON, [
    SHELL_PROBE,
    `--user-data-dir=${userData}`,
    `--remote-debugging-port=${debugPort}`,
  ], {
    env: {
      ...env,
      GPU_DIAG_FACTS_PORT: String(factsPort),
      GPU_DIAG_SWITCHES: '[]',
      ...(CAPTURES ? { GPU_CARD_CAPTURE_DIR: join(runDir, 'captures') } : {}),
      ...(CAPTURES && flag('capture-states') ? { GPU_CARD_CAPTURE_STATES: '1' } : {}),
      ...(flag('debugger-inject') ? { GPU_CARD_EARLY_SCRIPT: EARLY_SCRIPT } : { GPU_CARD_EARLY_PRELOAD: EARLY_PRELOAD }),
    },
    cwd: SNAPSHOT,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  const stderrPath = join(runDir, 'shell-stderr.log');
  child.stderr.on('data', chunk => {
    if (stderr.length < 200000) stderr += chunk.toString('utf8');
    try { writeFileSync(stderrPath, stderr); } catch {}
  });
  child.once('exit', (code, signal) => { run.shellExit = { pid: child.pid, code, signal, at: Date.now() }; });
  shell = child;
  shellPid = child.pid;
  const startedAt = performance.now();
  phase('shell-spawn', 'shell spawned', { pid: shellPid, debugPort, factsPort });

  // 尽量早连浏览器 CDP 启动 trace，覆盖首绘。
  try {
    browser = await browserCdp(debugPort);
    if (!flag('no-trace')) {
      await browser.send('Tracing.start', {
        transferMode: 'ReportEvents',
        traceConfig: {
          includedCategories: [
            'devtools.timeline',
            'disabled-by-default-devtools.timeline',
            'disabled-by-default-devtools.timeline.frame',
            'blink',
            'cc',
            'disabled-by-default-devtools.screenshot',
          ],
        },
      });
      tracing = true;
      phase('trace-start', 'browser tracing started', { atPerformance: performance.now() });
    }
  } catch (error) {
    run.warnings.push(`browser CDP/trace unavailable: ${error.message}`);
  }

  let mounted = false;
  for (let i = 0; i < 400; i++) {
    try {
      if (debug === null) debug = await pageCdp(debugPort);
      mounted = await debug.evaluate(`!!document.querySelector('[data-sh-tree-mount]')`);
      if (mounted) break;
    } catch {}
    await sleep(100);
  }
  if (!mounted) throw Error('frontend mount timeout');
  phase('first-mount', 'frontend mount / DOM ready', { mountedMs: performance.now() - startedAt, pid: shellPid });
  let ready = false;
  for (let i = 0; i < 200; i++) {
    ready = await debug.evaluate(`document.readyState === 'complete' && Array.from(document.scripts).some(script => script.src.endsWith('/client.js'))`);
    if (ready) break;
    await sleep(100);
  }
  if (!ready) throw Error('client.js load timeout');
  phase('frontend-ready', 'client.js loaded', { readyMs: performance.now() - startedAt });
  try { await debug.send('Page.bringToFront'); } catch {}
  await sleep(250);
}

async function main() {
  phase('run-start', 'observer start', { snapshotLabel: LABEL, variant: variantInfo?.kind ?? 'baseline', idleMs: IDLE_MS });
  await startHost();
  await startShell();
  await sleep(IDLE_MS);
  await debug.send('Performance.enable').catch(() => {});
  const metrics = await debug.send('Performance.getMetrics').catch(() => null);
  const obs = await debug.evaluate(`(() => {
    const preloadDump = (() => {
      try { return window.__cardEarlyObs && typeof window.__cardEarlyObs.dump === 'function' ? JSON.parse(window.__cardEarlyObs.dump()) : null; }
      catch (error) { return { error: String(error) }; }
    })();
    const injectedObs = window.__cardObs ? JSON.parse(JSON.stringify(window.__cardObs)) : null;
    const paint = performance.getEntriesByType('paint').map(e => ({ name: e.name, startTime: e.startTime, duration: e.duration }));
    const nav = performance.getEntriesByType('navigation').map(e => ({
      type: e.type, startTime: e.startTime, domContentLoadedEventEnd: e.domContentLoadedEventEnd,
      loadEventEnd: e.loadEventEnd, responseEnd: e.responseEnd, duration: e.duration,
    }));
    const page = {
      href: location.href, title: document.title, readyState: document.readyState,
      visibilityState: document.visibilityState, hasFocus: document.hasFocus(),
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      cardCount: document.querySelectorAll('[data-sh-device-summary]').length,
      statusNodes: document.querySelectorAll('[data-sh-device-status]').length,
      status: document.querySelector('[data-sh-device-status]')?.getAttribute('data-sh-device-status') ?? null,
      cardText: (document.querySelector('[data-sh-device-status]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
    };
    return { preloadDump, injectedObs, paint, nav, page, earlyInjected: typeof window.__cardObs !== 'undefined', preloadPresent: !!(window.__cardEarlyObs && window.__cardEarlyObs.present), timeOrigin: performance.timeOrigin, now: performance.now() };
  })()`);
  const preloadObs = obs.preloadDump && obs.preloadDump.error === undefined ? obs.preloadDump : null;
  const cardObs = obs.injectedObs ?? preloadObs ?? null;
  let shellObservation = null;
  try {
    shellObservation = JSON.parse(readFileSync(join(home, 'shell-baseline-observation.json'), 'utf8'));
  } catch (error) {
    run.warnings.push(`shell observation unavailable: ${error.message}`);
  }
  let facts = null;
  try {
    const response = await fetch(`http://127.0.0.1:${shellObservation?.factsPort ?? JSON.parse(readFileSync(join(home, 'facts-port.txt'), 'utf8'))}/facts`);
    facts = await response.json();
    writeFileSync(join(runDir, 'facts.json'), `${JSON.stringify(facts, null, 2)}\n`);
  } catch (error) {
    run.warnings.push(`facts unavailable: ${error.message}`);
  }
  if (shellObservation !== null) writeFileSync(join(runDir, 'shell-observation.json'), `${JSON.stringify(shellObservation, null, 2)}\n`);
  run.factsFile = facts === null ? null : 'facts.json';
  run.factsSummary = facts === null ? null : {
    display: facts.display?.primary ?? null,
    windows: facts.windows ?? null,
    gpuFeatureStatus: facts.gpu?.featureStatus ?? null,
    gpuInfoError: facts.gpu?.infoError ?? null,
    gpuInfoAvailable: facts.gpu?.info !== null && facts.gpu?.info !== undefined,
    events: facts.events ?? null,
  };
  run.shellObservationFile = shellObservation === null ? null : 'shell-observation.json';
  run.snapshotObservation = shellObservation === null ? null : {
    source: shellObservation.source,
    marker: shellObservation.marker,
    variant: shellObservation.variant,
    loaded: shellObservation.loaded,
    factsPort: shellObservation.factsPort,
    switches: shellObservation.switches,
  };
  run.earlyInjection = facts?.extra?.earlyInjection ?? shellObservation?.earlyInjection ?? null;
  run.earlyPreload = facts?.extra?.earlyPreload ?? shellObservation?.earlyPreload ?? null;
  run.captures = facts?.extra?.captures ?? shellObservation?.captures ?? null;
  try { run.earlyHookLog = readFileSync(join(home, 'early-hook.log'), 'utf8'); } catch {}
  const firstPaintFile = {
    schema: 'skylight-gpu-card-first-paint-observation/1',
    capturedAt: Date.now(),
    timeOrigin: obs.timeOrigin,
    now: obs.now,
    observationMode: obs.injectedObs !== null ? 'debugger-inject' : (preloadObs !== null ? 'preload' : 'none'),
    earlyInjected: obs.earlyInjected,
    preloadPresent: obs.preloadPresent,
    page: obs.page,
    paintEntries: obs.paint,
    navigationEntries: obs.nav,
    performanceMetrics: metrics?.metrics ?? null,
    cardObs,
  };
  writeFileSync(join(runDir, 'first-paint-observation.json'), `${JSON.stringify(firstPaintFile, null, 2)}\n`);
  run.firstPaintObservationFile = 'first-paint-observation.json';
  run.observation = {
    page: obs.page,
    earlyInjected: obs.earlyInjected,
    preloadPresent: obs.preloadPresent,
    observationMode: firstPaintFile.observationMode,
    timeOrigin: obs.timeOrigin,
    capturedAt: Date.now(),
    now: obs.now,
    paintEntries: obs.paint,
    navigationEntries: obs.nav,
    performanceMetrics: metrics?.metrics ?? null,
    stateTimeline: (cardObs?.states ?? []).map(state => ({
      t: state.t,
      wall: state.wall,
      source: state.source,
      status: state.snapshot?.status ?? null,
      empty: state.snapshot?.empty ?? null,
      text: state.snapshot?.text ?? null,
      rect: state.snapshot?.rect ?? null,
      offset: state.snapshot?.offset ?? null,
      buttons: state.snapshot?.buttons ?? null,
    })),
    counts: {
      states: cardObs?.states?.length ?? 0,
      cardMutations: cardObs?.cardMutations?.length ?? 0,
      frames: cardObs?.frames?.length ?? 0,
      paints: cardObs?.paints?.length ?? 0,
      layoutShifts: cardObs?.layoutShifts?.length ?? 0,
      longTasks: cardObs?.longTasks?.length ?? 0,
    },
    cardObsErrors: cardObs?.errors ?? null,
  };
  run.flags = { captureStates: flag('capture-states'), captures: CAPTURES, debuggerInject: flag('debugger-inject'), noTrace: flag('no-trace') };
  phase('observe-end', 'observation captured', { states: cardObs?.states?.length ?? 0, cardMutations: cardObs?.cardMutations?.length ?? 0 });

  // 稳定截图（观测结束后，不参与首绘计数）。
  try {
    const shot = await debug.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const buffer = Buffer.from(shot.data, 'base64');
    writeFileSync(join(runDir, 'stable-cdp.png'), buffer);
    run.stableScreenshot = { path: 'stable-cdp.png', bytes: buffer.length, sha256: sha256(buffer), width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  } catch (error) {
    run.warnings.push(`stable screenshot: ${error.message}`);
  }

  if (tracing && browser !== null) {
    try {
      const before = browser.events.length;
      await browser.send('Tracing.end');
      for (let i = 0; i < 200; i++) {
        if (browser.events.some((event, index) => index >= before && event.method === 'Tracing.tracingComplete')) break;
        await sleep(100);
      }
      const collected = [];
      for (const event of browser.events.slice(before)) {
        if (event.method === 'Tracing.dataCollected') collected.push(...(event.params?.value ?? []));
      }
      run.trace = summarizeTrace(collected, runDir);
      phase('trace-end', 'browser tracing stopped', { events: collected.length });
    } catch (error) {
      run.warnings.push(`trace stop: ${error.message}`);
    }
  }
  run.finishedAt = nowIso();
}

function summarizeTrace(events, outDir) {
  const counts = {};
  const layout = [];
  const paints = [];
  const screenshots = [];
  const interesting = new Set(['Layout', 'UpdateLayoutTree', 'Paint', 'RasterTask', 'PrePaint', 'Layerize', 'CompositeLayers', 'BeginFrame', 'DrawFrame', 'Commit', 'Screenshot', 'firstMeaningfulPaint', 'firstMeaningfulPaintCandidate', 'navigationStart', 'CommitLoad', 'AnimationFrame::StyleAndLayout']);
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const event of events) {
    const name = event.name;
    counts[name] = (counts[name] ?? 0) + 1;
    if (typeof event.ts === 'number') {
      if (event.ts < minTs) minTs = event.ts;
      if (event.ts > maxTs) maxTs = event.ts;
    }
    if (name === 'Layout') {
      layout.push({
        ts: event.ts, dur: event.dur ?? null, ph: event.ph, pid: event.pid, tid: event.tid,
        beginData: event.args?.beginData ?? null, endData: event.args?.endData ?? null,
      });
    } else if (name === 'Paint') {
      paints.push({
        ts: event.ts, dur: event.dur ?? null, ph: event.ph, pid: event.pid, tid: event.tid,
        data: event.args?.data ?? null, beginData: event.args?.beginData ?? null,
      });
    } else if (name === 'Screenshot' && typeof event.args?.snapshot === 'string') {
      const index = screenshots.length + 1;
      const file = `trace-frame-${String(index).padStart(3, '0')}.png`;
      const buffer = Buffer.from(event.args.snapshot, 'base64');
      writeFileSync(join(outDir, file), buffer);
      screenshots.push({ index, ts: event.ts, file, bytes: buffer.length, sha256: sha256(buffer) });
    }
  }
  const layoutDurations = layout.map(row => row.dur ?? 0).filter(value => Number.isFinite(value));
  const paintDurations = paints.map(row => row.dur ?? 0).filter(value => Number.isFinite(value));
  const sum = values => values.reduce((total, value) => total + value, 0);
  const summary = {
    totalEvents: events.length,
    minTs,
    maxTs,
    counts: Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 120)),
    layoutCount: layout.length,
    layoutTotalDurationUs: sum(layoutDurations),
    layouts: layout.slice(0, 200),
    paintCount: paints.length,
    paintTotalDurationUs: sum(paintDurations),
    paints: paints.slice(0, 200),
    screenshots,
  };
  writeFileSync(join(outDir, 'trace-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  // 只保留与首绘/布局/绘制/截图相关的原始事件（压缩体积，仍可复核）。
  const kept = events.filter(event => interesting.has(event.name));
  writeFileSync(join(outDir, 'trace-filtered.ndjson'), `${kept.map(event => JSON.stringify(event)).join('\n')}\n`);
  return {
    file: 'trace-summary.json',
    filteredFile: 'trace-filtered.ndjson',
    filteredEvents: kept.length,
    totalEvents: events.length,
    layoutCount: summary.layoutCount,
    paintCount: summary.paintCount,
    screenshotCount: screenshots.length,
    counts: summary.counts,
    minTs,
    maxTs,
  };
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  run.errors.push(String(error && error.stack ? error.stack : error));
  exitCode = 1;
} finally {
  try { debug?.close(); } catch {}
  try { browser?.close(); } catch {}
  try {
    if (shellPid !== null) {
      killTree(shellPid);
      run.shellExit = { ...(run.shellExit ?? {}), cleanup: await waitGone(shellPid, 10000) };
    }
  } catch (error) { run.warnings.push(`shell cleanup: ${error.message}`); }
  try {
    if (host !== null) {
      const stopped = await control('stop').catch(error => ({ error: error.message }));
      run.shutdown = { stop: stopped, hostExit: await Promise.race([hostExit, sleep(15000).then(() => ({ timeout: true }))]) };
      if (host !== null && host.exitCode === null) killTree(host.pid);
    }
  } catch (error) { run.warnings.push(`host cleanup: ${error.message}`); }
  try {
    rmSync(home, { recursive: true, force: true });
    run.homeCleaned = true;
  } catch (error) { run.warnings.push(`home cleanup: ${error.message}`); }
  run.finishedAt = run.finishedAt ?? nowIso();
  writeFileSync(join(runDir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  console.log(JSON.stringify({ runDir, exitCode, errors: run.errors.length, warnings: run.warnings.length, states: run.observation?.counts?.states ?? 0, trace: run.trace ? { layoutCount: run.trace.layoutCount, paintCount: run.trace.paintCount, screenshots: run.trace.screenshotCount } : null }));
  process.exit(exitCode);
}
