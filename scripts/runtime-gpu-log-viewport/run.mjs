#!/usr/bin/env node
// 日志视口 GPU 光栅成本验证：单轮执行器（Windows Node）。
//
// 固定：1280x820 / DPR=1 / 同一图形后端 / 同 1000 行 / 同滚动轨迹。
// 唯一变量：快照副本 client.js 的 LOG_OVERSCAN_ROWS；字形对照另换输入行样式。
// 复用 runtime-perf 的隔离 Host/模拟串口、runtime-gpu-diagnose 的采样器与事实端点。
import { fork, spawn, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import net from 'node:net';
import http from 'node:http';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const flag = name => args.includes(`--${name}`);

const CONFIG_PATH = resolve(option('config', join(SCRIPT_ROOT, 'config.json')));
const CONFIG = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
const LV = CONFIG.logViewport ?? {};
const PH = LV.phases ?? {};
const SCROLL = LV.scroll ?? {};
const WINDOW = LV.window ?? {};

const LABEL = option('label', 'B');
const SNAPSHOT = resolve(option('snapshot', ''));
const CONDITION = option('condition', 'base-ov8');
const OVERSCAN = Number(option('overscan', LV.overscan?.baseline ?? 8));
const CONTENT = option('content', 'varied');
const RUN_NAME = option('run-name', '');
const OUT = resolve(option('out', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-log-viewport', 'runs')));
const RUNTIME_PERF = resolve(option('runtime-perf', join(SCRIPT_ROOT, '..', 'runtime-perf')));
const INTERVAL_MS = Number(option('interval', CONFIG.sampling?.intervalMs ?? 500));
const IDLE_MS = Number(option('idle-ms', PH.idleMs ?? 8000));
const EMPTY_LOG_SETTLE_MS = Number(option('empty-log-settle-ms', PH.emptyLogSettleMs ?? 3000));
const FEED_COUNT = Number(option('feed-count', PH.feedCount ?? 1000));
const FEED_DELAY = Number(option('feed-delay', PH.feedDelayMs ?? 2));
const FEED_SETTLE_MS = Number(option('feed-settle-ms', PH.feedSettleMs ?? 3000));
const TOP_SETTLE_MS = Number(option('top-settle-ms', PH.topSettleMs ?? 1500));
const SCROLL_SETTLE_MS = Number(option('scroll-settle-ms', PH.scrollSettleMs ?? 2000));
const MEASURE_MS = Number(option('measure-ms', PH.measureMs ?? 3000));
const SCREENSHOT_SETTLE_MS = Number(option('screenshot-settle-ms', PH.screenshotSettleMs ?? 800));
const SCROLL_STEP_PX = Number(option('scroll-step-px', SCROLL.stepPx ?? 270));
const SCROLL_INTERVAL_MS = Number(option('scroll-interval-ms', SCROLL.intervalMs ?? 40));
const SCROLL_MAX_STEPS = Number(option('scroll-max-steps', SCROLL.maxSteps ?? 500));

assert.ok(SNAPSHOT !== '', '--snapshot <dir> required');
assert.ok(['varied', 'repeat'].includes(CONTENT), '--content varied|repeat');
assert.ok(Number.isInteger(OVERSCAN) && OVERSCAN >= 0, '--overscan must be a non-negative integer');
assert.ok(existsSync(join(SNAPSHOT, '.baseline-source.json')), `snapshot missing marker: ${SNAPSHOT}`);
const ELECTRON = option('electron', process.env.GPU_DIAG_ELECTRON || require('electron'));
const FIXTURE = join(SCRIPT_ROOT, 'fixture-log-viewport.mjs');
const SHELL_PROBE = join(SCRIPT_ROOT, 'shell-probe.mjs');
const SAMPLER = join(SCRIPT_ROOT, '..', 'runtime-gpu-diagnose', 'sampler.ps1');
const TOKEN_HEADER_MODULE = join(SNAPSHOT, 'host/protocol.js');
assert.ok(existsSync(FIXTURE), `fixture missing: ${FIXTURE}`);
assert.ok(existsSync(SHELL_PROBE), `shell probe missing: ${SHELL_PROBE}`);
assert.ok(existsSync(SAMPLER), `sampler missing: ${SAMPLER}`);
assert.ok(existsSync(join(RUNTIME_PERF, 'fixture.mjs')), `runtime-perf missing: ${RUNTIME_PERF}`);

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const fileHash = path => sha256(readFileSync(path));
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
const nowIso = () => new Date().toISOString();
const MiB = 1024 * 1024;

const marker = JSON.parse(readFileSync(join(SNAPSHOT, '.baseline-source.json'), 'utf8'));
const versionMarker = JSON.parse(readFileSync(join(SNAPSHOT, 'version-marker.json'), 'utf8'));
const variantInfo = existsSync(join(SNAPSHOT, 'variant.json')) ? JSON.parse(readFileSync(join(SNAPSHOT, 'variant.json'), 'utf8')) : null;
const variantModifiedPaths = Array.isArray(variantInfo?.modifiedPaths) ? variantInfo.modifiedPaths : [];
assert.equal(marker.label, LABEL, `snapshot label ${marker.label} != --label ${LABEL}`);
if (variantInfo !== null) {
  assert.equal(variantInfo.sourceCommit, marker.commit, 'variant sourceCommit mismatch');
  assert.equal(variantInfo.sourceTree, marker.tree, 'variant sourceTree mismatch');
  assert.equal(variantInfo.sourceArchiveSha256, marker.archiveSha256, 'variant sourceArchiveSha256 mismatch');
}
if (OVERSCAN === Number(LV.overscan?.baseline ?? 8)) {
  // 基线档必须没有变体；repeat 字形对照也使用基线快照。
  assert.equal(variantInfo, null, 'baseline overscan must use an unmodified snapshot');
} else {
  assert.ok(variantInfo !== null, 'non-baseline overscan requires a variant snapshot');
  assert.equal(variantInfo.parameter?.after, OVERSCAN, `variant overscan ${variantInfo.parameter?.after} != --overscan ${OVERSCAN}`);
}

const home = mkdtempSync(join(tmpdir(), 'skylight-log-viewport-round-'));
assert.ok(/skylight-log-viewport-round-/.test(home), `home prefix mismatch: ${home}`);
const runTag = RUN_NAME !== '' ? RUN_NAME : `${CONDITION}-${CONTENT}-ov${OVERSCAN}`;
const runDir = join(OUT, runTag);
assert.ok(!existsSync(runDir), `output already exists: ${runDir}`);
mkdirSync(join(runDir, 'facts'), { recursive: true });
mkdirSync(join(runDir, 'screenshots'), { recursive: true });
const samplesPath = join(runDir, 'samples.ndjson');
const scrollPath = join(runDir, 'scroll.ndjson');

// 每轮一份冻结的输入配置：fixture 只读它，证据里保留原文与哈希。
const runConfig = JSON.parse(JSON.stringify(CONFIG));
runConfig.input = {
  ...CONFIG.input,
  lineStyle: CONTENT,
  ...(CONTENT === 'repeat' ? { repeatChar: CONFIG.input.repeatChar ?? 'A' } : {}),
};
runConfig.logViewport = {
  ...runConfig.logViewport,
  run: { condition: CONDITION, overscan: OVERSCAN, content: CONTENT, label: LABEL, snapshot: marker.label },
};
const runConfigPath = join(runDir, 'run-config.json');
writeFileSync(runConfigPath, `${JSON.stringify(runConfig, null, 2)}\n`);

const rawEnv = { ...process.env };
for (const key of Object.keys(rawEnv)) {
  if (key.startsWith('DSH_') || key.startsWith('SKYLIGHT_')) delete rawEnv[key];
}
const env = {
  ...rawEnv,
  RETEST_SNAPSHOT_ROOT: SNAPSHOT,
  RETEST_CONFIG_PATH: runConfigPath,
  RETEST_EXPECT_LABEL: marker.label,
  RETEST_EXPECT_COMMIT: marker.commit,
  RETEST_EXPECT_TREE: marker.tree,
  RETEST_EXPECT_ARCHIVE_SHA256: marker.archiveSha256,
  BASELINE_SOURCE_ROOT: SNAPSHOT,
  SKYLIGHT_HOME: home,
  SKYLIGHT_ALLOWED_PROJECTS: CONFIG.project,
  IO_WORKBENCH_HOME: home,
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'roaming'),
  LOCALAPPDATA: join(home, 'local'),
  TEMP: home,
  TMP: home,
};
delete env.ELECTRON_RUN_AS_NODE;

const run = {
  schema: 'skylight-gpu-log-viewport-run/1',
  runTag,
  condition: CONDITION,
  overscan: OVERSCAN,
  content: CONTENT,
  label: LABEL,
  startedAt: nowIso(),
  finishedAt: null,
  stopReason: null,
  config: { path: CONFIG_PATH, sha256: fileHash(CONFIG_PATH), runConfig: { path: 'run-config.json', sha256: fileHash(runConfigPath), input: runConfig.input, logViewport: { phases: runConfig.logViewport.phases, scroll: runConfig.logViewport.scroll, window: runConfig.logViewport.window } } },
  snapshot: {
    path: '<temp>',
    label: marker.label,
    commit: marker.commit,
    tree: marker.tree,
    archiveSha256: marker.archiveSha256,
    createdAt: marker.createdAt,
    files: marker.fileCount,
    packageVersion: versionMarker.packageVersion ?? null,
    variant: variantInfo,
    windowHtmlSha256: fileHash(join(SNAPSHOT, 'shell/window.html')),
  },
  runtimePerf: { root: '<repo>/scripts/runtime-perf', fixtureSha256: fileHash(join(RUNTIME_PERF, 'fixture.mjs')) },
  scripts: ['run.mjs', 'shell-probe.mjs', 'fixture-log-viewport.mjs', 'prepare.mjs', 'config.json'].map(name => ({
    name,
    sha256: fileHash(name === 'config.json' ? CONFIG_PATH : join(SCRIPT_ROOT, name)),
  })),
  electron: { exe: '<repo>/node_modules/electron/dist/electron.exe', packageElectron: readElectronVersion() },
  environment: collectEnvironment(),
  launch: {
    shellProbe: 'shell-probe.mjs',
    fixture: 'fixture-log-viewport.mjs',
    env: {
      SKYLIGHT_HOME: '<temp>',
      USERPROFILE: '<temp>',
      APPDATA: '<temp>/roaming',
      LOCALAPPDATA: '<temp>/local',
      TEMP: '<temp>',
      TMP: '<temp>',
      SKYLIGHT_ALLOWED_PROJECTS: CONFIG.project,
    },
    switches: [],
    contentPixels: `${WINDOW.width}x${WINDOW.height}`,
  },
  home: '<temp>',
  phases: [],
  facts: [],
  screenshots: [],
  states: {},
  feed: null,
  scroll: null,
  session: null,
  errors: [],
  warnings: [],
  samples: { path: 'samples.ndjson', intervalMs: INTERVAL_MS, lines: 0 },
  integrity: {},
  validation: {},
};

function readElectronVersion() {
  try {
    const pkg = join(dirname(ELECTRON), '..', 'package.json');
    return JSON.parse(readFileSync(pkg, 'utf8')).version ?? null;
  } catch { return null; }
}

function collectEnvironment() {
  const psCode = `
$os=Get-CimInstance Win32_OperatingSystem;
$cs=Get-CimInstance Win32_ComputerSystem;
$cpu=Get-CimInstance Win32_Processor | Select-Object -First 1;
$disp=@(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,AdapterRAM,VideoModeDescription,CurrentHorizontalResolution,CurrentVerticalResolution);
$mon=@(Get-CimInstance Win32_DesktopMonitor | Select-Object Name,ScreenWidth,ScreenHeight);
$screen=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;
@{os=@{caption=$os.Caption;version=$os.Version;build=$os.BuildNumber};computer=@{manufacturer=$cs.Manufacturer;model=$cs.Model;memoryBytes=[int64]$cs.TotalPhysicalMemory};cpu=@{name=$cpu.Name;cores=$cpu.NumberOfCores;logical=$cpu.NumberOfLogicalProcessors};gpu=$disp;monitors=$mon;primaryScreen=@{width=$screen.Width;height=$screen.Height}} | ConvertTo-Json -Depth 5 -Compress`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; ${psCode}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 }).trim();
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
      if (events.length > 200000) events.splice(0, 50000);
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

async function cdp(port) {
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
    await sleep(100);
  }
  throw Error('browser CDP timeout');
}

async function facts(phaseName, { metrics = false } = {}) {
  for (let i = 0; i < 100; i++) {
    try {
      const port = Number(readFileSync(join(home, 'facts-port.txt'), 'utf8'));
      const response = await fetch(`http://127.0.0.1:${port}/facts${metrics ? '?metrics=1' : ''}`);
      const body = await response.json();
      const safeName = phaseName.replace(/[^A-Za-z0-9_.-]+/g, '_');
      const path = join(runDir, 'facts', `${safeName}.json`);
      writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
      run.facts.push({
        at: body.at,
        phase: phaseName,
        path: `facts/${safeName}.json`,
        sha256: fileHash(path),
        display: body.display?.primary,
        windows: body.windows,
        gpuFeatureStatus: body.gpu?.featureStatus,
        gpuInfo: body.gpu?.info === null || body.gpu?.info === undefined ? null : {
          displayType: body.gpu.info.display_type ?? null,
          glRenderer: body.gpu.info.gl_renderer ?? null,
          glVendor: body.gpu.info.gl_vendor ?? null,
          glVersion: body.gpu.info.gl_version ?? null,
          glImplementationParts: body.gpu.info.gl_implementation_parts ?? null,
          skiaBackendType: body.gpu.info.skia_backend_type ?? null,
          inProcessGpu: body.gpu.info.in_process_gpu ?? null,
        },
        metrics: metrics ? body.metrics : undefined,
      });
      return body;
    } catch {
      await sleep(100);
    }
  }
  run.warnings.push(`facts unavailable at ${phaseName}`);
  return null;
}

async function pageFacts(debug) {
  return debug.evaluate(`({
    href: location.href,
    readyState: document.readyState,
    title: document.title,
    visibilityState: document.visibilityState,
    hasFocus: document.hasFocus(),
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    outerWidth: window.outerWidth,
    outerHeight: window.outerHeight,
    devicePixelRatio: window.devicePixelRatio,
    screenX: window.screenX,
    screenY: window.screenY,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    treeRows: document.querySelectorAll('[data-sh-tree-row]').length,
    treeMount: !!document.querySelector('[data-sh-tree-mount]'),
    clientLoaded: Array.from(document.scripts).some(script => script.src.endsWith('/client.js')),
    bodyChildren: document.body ? document.body.children.length : 0,
    logExists: !!document.querySelector('[data-dsl-log-session]'),
    logRows: document.querySelectorAll('.dsl-log-row').length,
    deviceStatus: document.querySelectorAll('[data-sh-device-status], .sh-device-status').length
  })`);
}

// 只读视口状态：painted 区间来自 data-dsl-index，visible 区间用 scrollTop/行高推算，
// 不做逐行 getBoundingClientRect（避免观测本身改变布局/绘制成本）。
const LOG_STATE_EXPR = `(() => {
  const el = document.querySelector('[data-dsl-log-session]');
  if (!el) return null;
  const rows = Array.from(el.querySelectorAll(':scope > .dsl-log-row'));
  const indexOf = row => Number(row.getAttribute('data-dsl-index'));
  const paintedStart = rows.length ? indexOf(rows[0]) : null;
  const paintedEnd = rows.length ? indexOf(rows[rows.length - 1]) + 1 : null;
  const firstRow = rows.length ? rows[0] : null;
  const rect = el.getBoundingClientRect();
  const rowHeight = firstRow ? firstRow.getBoundingClientRect().height : null;
  const scrollTop = el.scrollTop;
  const clientHeight = el.clientHeight;
  const scrollHeight = el.scrollHeight;
  const hintAboveEl = document.querySelector('[data-dsl-folded-lines]');
  const hintBelowEl = document.querySelector('[data-dsl-follow-lines]');
  const hintAbove = hintAboveEl ? Number(hintAboveEl.getAttribute('data-dsl-folded-lines')) : 0;
  const hintBelow = hintBelowEl ? Number(hintBelowEl.getAttribute('data-dsl-follow-lines')) : 0;
  const rowH = rowHeight && rowHeight > 0 ? rowHeight : 27;
  const scrollLineCount = Math.round((scrollHeight - 4) / rowH);
  const visibleStart = Math.floor(scrollTop / rowH);
  const visibleEnd = Math.min(scrollLineCount, Math.ceil((scrollTop + clientHeight) / rowH));
  const visibleRows = rows.filter(row => {
    const index = indexOf(row);
    return index >= visibleStart && index < visibleEnd;
  });
  const rowsCs = firstRow ? getComputedStyle(firstRow) : null;
  const elCs = getComputedStyle(el);
  return {
    t: performance.now(),
    scrollTop, clientHeight, scrollHeight, scrollLineCount, hintAbove, hintBelow,
    lineCountExpected: hintAbove + Math.max(0, visibleEnd - visibleStart) + hintBelow,
    lineCountObserved: hintAbove + visibleRows.length + hintBelow,
    rowHeight, paintedStart, paintedEnd, paintedCount: rows.length,
    contiguous: rows.length > 0 && paintedEnd - paintedStart === rows.length,
    visibleStart, visibleEnd, visibleCount: visibleRows.length,
    visibleRows: visibleRows.map(row => ({ index: indexOf(row), text: row.textContent ?? '' })),
    firstRowText: firstRow ? (firstRow.textContent ?? '') : null,
    lastRowText: rows.length ? (rows[rows.length - 1].textContent ?? '') : null,
    font: rowsCs ? rowsCs.font : null,
    fontSize: rowsCs ? rowsCs.fontSize : null,
    lineHeight: rowsCs ? rowsCs.lineHeight : null,
    fontFamily: rowsCs ? rowsCs.fontFamily : null,
    logFont: elCs.font,
    logFontSize: elCs.fontSize,
    logLineHeight: elCs.lineHeight,
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    clientWidth: el.clientWidth,
    columns: el.getAttribute('data-dsl-log-columns'),
    lineHeightAttr: el.getAttribute('data-dsl-log-line-height'),
    following: el.dataset ? (el.dataset.dslFollow ?? null) : null
  };
})()`;

async function logState(debug) {
  return debug.evaluate(LOG_STATE_EXPR);
}

function textSignature(state) {
  if (state === null || !Array.isArray(state.visibleRows)) return null;
  return sha256(Buffer.from(state.visibleRows.map(row => `${row.index}:${row.text}`).join('\n'), 'utf8'));
}

function stateSummary(state) {
  if (state === null) return null;
  return {
    t: state.t,
    scrollTop: state.scrollTop,
    clientHeight: state.clientHeight,
    scrollHeight: state.scrollHeight,
    scrollLineCount: state.scrollLineCount,
    hintAbove: state.hintAbove,
    hintBelow: state.hintBelow,
    lineCountExpected: state.lineCountExpected,
    lineCountObserved: state.lineCountObserved,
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
    visibleTextSha256: textSignature(state),
  };
}

function pngSize(buffer) {
  if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function screenshot(debug, name) {
  try {
    const shot = await debug.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const buffer = Buffer.from(shot.data, 'base64');
    const path = join(runDir, 'screenshots', `${name}-cdp.png`);
    writeFileSync(path, buffer);
    const entry = {
      name,
      kind: 'cdp-page-capture',
      path: `screenshots/${name}-cdp.png`,
      bytes: buffer.length,
      sha256: sha256(buffer),
      png: pngSize(buffer),
      at: Date.now(),
    };
    run.screenshots.push(entry);
    return entry;
  } catch (error) {
    run.warnings.push(`cdp screenshot ${name}: ${error.message}`);
    return null;
  }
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

function expectedSnapshotHash(path) {
  if (variantModifiedPaths.includes(path)) {
    const file = variantInfo?.files?.[path];
    assert.ok(file !== null && typeof file === 'object' && typeof file.afterSha256 === 'string', `variant missing hash: ${path}`);
    return file.afterSha256;
  }
  const row = marker.files.find(item => item.path === path);
  assert.ok(row !== undefined, `marker missing file: ${path}`);
  return row.sha256;
}

function snapshotIntegrity() {
  const changed = [];
  for (const row of marker.files) {
    try {
      const actual = fileHash(join(SNAPSHOT, row.path));
      if (actual !== expectedSnapshotHash(row.path)) changed.push(row.path);
    } catch { changed.push(row.path); }
  }
  return { checked: marker.files.length, changed, variantModifiedPaths };
}

let host = null;
let hostExit = null;
let discovery = null;
let rootToken = null;
let session = null;
let shell = null;
let shellPid = null;
let debug = null;
let browser = null;
let sampler = null;
let samplerPid = null;
let extraWs = null;
let controlSeq = 0;
const controlWaiters = new Map();

function control(command, args = {}) {
  return new Promise((resolvePromise, reject) => {
    const id = ++controlSeq;
    const timer = setTimeout(() => { controlWaiters.delete(id); reject(Error(`fixture command timeout: ${command}`)); }, 120000);
    controlWaiters.set(id, {
      resolve: value => { clearTimeout(timer); resolvePromise(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    host.send({ id, command, ...args });
  });
}

function httpRequest(path, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolvePromise, reject) => {
    const url = new URL(path, discovery.url);
    const request = http.request(url, { method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolvePromise({ status: response.statusCode, json, text });
      });
    });
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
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
  const stderrPath = join(runDir, 'host-stderr.log');
  host.stderr.on('data', chunk => { try { appendFileSync(stderrPath, chunk); } catch {} });
  hostExit = new Promise(resolvePromise => host.once('exit', (code, signal) => resolvePromise({ code, signal, at: Date.now() })));
  discovery = await timed(new Promise((resolvePromise, reject) => {
    host.on('message', message => {
      if (message.ready) resolvePromise(message);
      else if (message.event) run.observerState = { ...(run.observerState ?? {}), hostEvents: [...(run.observerState?.hostEvents ?? []), message] };
      else if (controlWaiters.has(message.id)) {
        const waiter = controlWaiters.get(message.id);
        controlWaiters.delete(message.id);
        if (message.error) waiter.reject(Error(message.error));
        else waiter.resolve(message.value);
      }
    });
    host.once('exit', code => reject(Error(`fixture exited ${code}: ${stderr.slice(-500)}`)));
  }), 60000, 'Host ready');
  rootToken = discovery.token;
  run.host = {
    pid: discovery.pid,
    url: '<host>',
    port: discovery.port,
    versions: discovery.versions,
    version: discovery.version,
    home: '<temp>',
    config: discovery.config,
    loadedHashes: discovery.loadedHashes,
  };
  phase('host-ready', 'Host fixture ready', { hostPid: discovery.pid, hostReadyMs: discovery.hostReadyMs });
}

async function openSession() {
  const response = await httpRequest('/rpc', {
    headers: { 'content-type': 'application/json', 'x-skylight-token': rootToken },
    body: JSON.stringify({
      action: 'serial.open',
      params: { path: 'BENCH-SIMULATED', baudRate: 921600, projectKey: CONFIG.project, name: 'log viewport simulated serial' },
      client: { kind: 'shell' },
    }),
  });
  assert.equal(response.status, 200, `serial.open HTTP ${response.status}`);
  assert.equal(response.json?.ok, true, `serial.open failed: ${response.text.slice(0, 300)}`);
  session = response.json.value.session;
  run.session = { id: session.id, path: session.path ?? 'BENCH-SIMULATED', name: session.name ?? null };
  phase('session-created', 'Host serial.open (simulated transport)', { sessionId: session.id });
}

async function startSampler() {
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SAMPLER,
    '-Token', home,
    '-IntervalMs', String(INTERVAL_MS),
    '-DurationSec', String(CONFIG.sampling?.durationSec ?? 900),
    '-OutFile', samplesPath,
  ];
  if (discovery !== null) args.push('-RootPids', String(discovery.pid));
  if (discovery !== null) args.push('-HostPid', String(discovery.pid));
  sampler = spawn('powershell.exe', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  samplerPid = sampler.pid;
  let stderr = '';
  sampler.stderr.on('data', chunk => { if (stderr.length < 100000) stderr += chunk.toString('utf8'); });
  sampler.once('exit', code => { run.warnings.push(`sampler exit ${code}${stderr ? `: ${stderr.slice(-300)}` : ''}`); });
  for (let i = 0; i < 300; i++) {
    if (existsSync(samplesPath) && readFileSync(samplesPath, 'utf8').trimEnd().split('\n').length >= 1) break;
    await sleep(100);
  }
  phase('sampler-start', 'PowerShell sampler emitted first sample', { samplerPid, intervalMs: INTERVAL_MS });
  await sleep(Math.min(1500, INTERVAL_MS * 2));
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
    },
    cwd: SNAPSHOT,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  const stderrPath = join(runDir, 'shell-stderr.log');
  child.stderr.on('data', chunk => {
    if (stderr.length < 200000) stderr += chunk.toString('utf8');
    try { appendFileSync(stderrPath, chunk); } catch {}
  });
  child.once('exit', (code, signal) => {
    run.shellExits = [...(run.shellExits ?? []), { pid: child.pid, code, signal, at: Date.now() }];
  });
  shell = child;
  shellPid = child.pid;
  const startedAt = performance.now();
  phase('shell-spawn', 'shell spawned', { pid: shellPid, debugPort, factsPort, userData: '<temp>/ud' });

  const chain = await cdp(debugPort);
  debug = chain;
  try { browser = await browserCdp(debugPort); } catch (error) { run.warnings.push(`browser CDP unavailable: ${error.message}`); }

  let mounted = false;
  for (let i = 0; i < 400; i++) {
    mounted = await debug.evaluate(`!!document.querySelector('[data-sh-tree-mount]')`);
    if (mounted) break;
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
  const page = await pageFacts(debug);
  run.observerState = { ...(run.observerState ?? {}), pageAtReady: page };
  const ff = await facts('ready', { metrics: false });
  if (ff !== null) {
    const win = ff.windows?.find(row => row.visible) ?? ff.windows?.[0] ?? null;
    run.observerState.window = win;
    const expectedWidth = WINDOW.width ?? 1280;
    const expectedHeight = WINDOW.height ?? 820;
    if (win === null || win.contentBounds?.width !== expectedWidth || win.contentBounds?.height !== expectedHeight) {
      throw Error(`contentBounds mismatch: ${JSON.stringify(win?.contentBounds)} != ${expectedWidth}x${expectedHeight}`);
    }
    if (page?.devicePixelRatio !== 1) throw Error(`devicePixelRatio ${page?.devicePixelRatio} != 1`);
    if (page?.visibilityState !== 'visible') run.warnings.push(`visibilityState=${page?.visibilityState}`);
    if (page?.hasFocus !== true) run.warnings.push('page hasFocus=false');
  } else {
    run.warnings.push('ready facts unavailable; content bounds not asserted');
  }
  return { debug, debugPort, mountedMs: performance.now() - startedAt, page, ready };
}

async function clickSession() {
  const rows = await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).map(element => element.textContent)`);
  let clicked = false;
  for (let i = 0; i < 100; i++) {
    clicked = await debug.evaluate(`(() => { const row = Array.from(document.querySelectorAll('[data-sh-tree-row]')).find(element => element.textContent.includes('log viewport simulated serial')); if (!row) return false; row.click(); return true; })()`);
    if (clicked) break;
    await sleep(100);
  }
  run.observerState.treeRows = rows;
  run.observerState.clicked = clicked;
  if (!clicked) throw Error('session tree row not found for click');
  let logSeen = false;
  for (let i = 0; i < 100; i++) {
    logSeen = await debug.evaluate(`!!document.querySelector('[data-dsl-log-session]')`);
    if (logSeen) break;
    await sleep(100);
  }
  if (!logSeen) throw Error('log viewport did not mount after click');
  await sleep(500);
  phase('session-open', 'session row clicked and log viewport mounted', { clicked, rows });
}

async function waitLineCount(expected, timeoutMs = 15000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await logState(debug);
    if (last !== null && last.lineCountExpected === expected && last.contiguous === true) {
      return { state: last, waitedMs: Date.now() - started };
    }
    await sleep(200);
  }
  return { state: last, waitedMs: Date.now() - started, timeout: true };
}

async function resetTop() {
  await debug.evaluate(`(() => { const el = document.querySelector('[data-dsl-log-session]'); if (!el) return false; el.scrollTop = 0; return true; })()`);
  const started = Date.now();
  let last = null;
  while (Date.now() - started < 4000) {
    last = await logState(debug);
    if (last !== null && last.scrollTop === 0 && last.paintedStart === 0 && last.lineCountExpected === FEED_COUNT) {
      return { state: last, waitedMs: Date.now() - started };
    }
    await sleep(100);
  }
  return { state: last, waitedMs: Date.now() - started, timeout: true };
}

async function installScrollProbe() {
  return debug.evaluate(`(() => {
    const el = document.querySelector('[data-dsl-log-session]');
    if (!el) return { error: 'no log viewport' };
    const rowsOf = () => el.querySelectorAll(':scope > .dsl-log-row');
    const initial = rowsOf();
    const rowHeight = initial.length ? initial[0].getBoundingClientRect().height : 27;
    const hintBelowEl = document.querySelector('[data-dsl-follow-lines]');
    const hintAboveEl = document.querySelector('[data-dsl-folded-lines]');
    const hintBelow = hintBelowEl ? Number(hintBelowEl.getAttribute('data-dsl-follow-lines')) : 0;
    const hintAbove = hintAboveEl ? Number(hintAboveEl.getAttribute('data-dsl-folded-lines')) : 0;
    const visibleEnd = Math.ceil(el.clientHeight / rowHeight);
    const lineCountFromHints = hintBelow + visibleEnd;
    const lineCountFromHeight = Math.round((el.scrollHeight - 4) / rowHeight);
    const lineCount = lineCountFromHints === lineCountFromHeight ? lineCountFromHints : lineCountFromHeight;
    const probe = {
      frames: [], steps: [], stopped: false,
      rowHeight, lineCount, lineCountFromHints, lineCountFromHeight,
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      startedAt: performance.now(), scrollStartAt: null, scrollEndAt: null,
    };
    window.__lvProbe = probe;
    const sample = ts => {
      const rows = rowsOf();
      const first = rows.length ? Number(rows[0].getAttribute('data-dsl-index')) : -1;
      const last = rows.length ? Number(rows[rows.length - 1].getAttribute('data-dsl-index')) : -1;
      const scrollTop = el.scrollTop;
      const height = el.clientHeight;
      const visibleStart = Math.floor(scrollTop / rowHeight);
      const visibleEndNow = Math.min(lineCount, Math.ceil((scrollTop + height) / rowHeight));
      const overlap = rows.length === 0 ? 0 : Math.max(0, Math.min(visibleEndNow, last + 1) - Math.max(visibleStart, first));
      const gap = rows.length > 1 && (last - first + 1) !== rows.length;
      probe.frames.push([
        Math.round(ts * 100) / 100,
        Math.round(scrollTop * 100) / 100,
        first,
        last,
        rows.length,
        visibleStart,
        visibleEndNow,
        overlap,
        gap ? 1 : 0,
      ]);
    };
    const loop = ts => {
      if (probe.stopped) return;
      sample(ts);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    return {
      rowHeight, lineCount, lineCountFromHints, lineCountFromHeight,
      hintAbove, hintBelow, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    };
  })()`);
}

async function runScrollTrajectory() {
  return debug.evaluate(`(async () => {
    const el = document.querySelector('[data-dsl-log-session]');
    const probe = window.__lvProbe;
    if (!el || !probe) return { error: 'probe missing' };
    const step = ${JSON.stringify(SCROLL_STEP_PX)};
    const interval = ${JSON.stringify(SCROLL_INTERVAL_MS)};
    const maxSteps = ${JSON.stringify(SCROLL_MAX_STEPS)};
    const max = el.scrollHeight - el.clientHeight;
    el.scrollTop = 0;
    await new Promise(resolve => setTimeout(resolve, 50));
    let target = 0;
    let count = 0;
    probe.scrollStartAt = performance.now();
    const scrollStartWall = Date.now();
    await new Promise(resolve => {
      const timer = setInterval(() => {
        count += 1;
        target = Math.min(max, target + step);
        el.scrollTop = target;
        probe.steps.push([
          Math.round(performance.now() * 100) / 100,
          target,
          Math.round(el.scrollTop * 100) / 100,
        ]);
        if (target >= max || count >= maxSteps) {
          clearInterval(timer);
          probe.scrollEndAt = performance.now();
          resolve();
        }
      }, interval);
    });
    const scrollEndWall = Date.now();
    return {
      max, completed: target >= max, steps: probe.steps.length,
      scrollStartAt: probe.scrollStartAt, scrollEndAt: probe.scrollEndAt,
      scrollStartWall, scrollEndWall,
      actualEnd: el.scrollTop,
      rowHeight: probe.rowHeight, lineCount: probe.lineCount,
      lineCountFromHints: probe.lineCountFromHints, lineCountFromHeight: probe.lineCountFromHeight,
    };
  })()`);
}

async function dumpScrollProbe() {
  const dump = await debug.evaluate(`(() => {
    const probe = window.__lvProbe;
    if (!probe) return null;
    probe.stopped = true;
    return {
      frames: probe.frames, steps: probe.steps,
      rowHeight: probe.rowHeight, lineCount: probe.lineCount,
      lineCountFromHints: probe.lineCountFromHints, lineCountFromHeight: probe.lineCountFromHeight,
      startedAt: probe.startedAt, scrollStartAt: probe.scrollStartAt, scrollEndAt: probe.scrollEndAt,
    };
  })()`);
  if (dump === null) throw Error('scroll probe missing at dump');
  const stepRows = dump.steps.map(([t, target, actual]) => ({ type: 'step', t, target, actual }));
  const frameRows = dump.frames.map(([t, scrollTop, first, last, count, visibleStart, visibleEnd, overlap, gap]) => {
    const phase = dump.scrollStartAt !== null && t < dump.scrollStartAt
      ? 'pre'
      : dump.scrollEndAt !== null && t > dump.scrollEndAt ? 'settle' : 'scroll';
    return { type: 'frame', t, phase, scrollTop, paintedStart: first, paintedEnd: last + 1, paintedCount: count, visibleStart, visibleEnd, visibleCount: overlap, gap: gap === 1 };
  });
  const meta = {
    type: 'meta',
    schema: 'skylight-gpu-log-viewport-scroll/1',
    rowHeight: dump.rowHeight,
    lineCount: dump.lineCount,
    lineCountFromHints: dump.lineCountFromHints,
    lineCountFromHeight: dump.lineCountFromHeight,
    scrollStartAt: dump.scrollStartAt,
    scrollEndAt: dump.scrollEndAt,
    stepPx: SCROLL_STEP_PX,
    intervalMs: SCROLL_INTERVAL_MS,
  };
  const lines = [JSON.stringify(meta), ...stepRows.map(row => JSON.stringify(row)), ...frameRows.map(row => JSON.stringify(row))];
  writeFileSync(scrollPath, `${lines.join('\n')}\n`);
  const scrollFrames = frameRows.filter(row => row.phase === 'scroll');
  const intervals = [];
  for (let index = 1; index < scrollFrames.length; index += 1) intervals.push(scrollFrames[index].t - scrollFrames[index - 1].t);
  const sorted = [...intervals].sort((a, b) => a - b);
  const percentile = p => sorted.length === 0 ? null : sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
  const median = sorted.length === 0 ? null : (sorted.length % 2 === 0 ? (sorted[Math.floor(sorted.length / 2) - 1] + sorted[Math.floor(sorted.length / 2)]) / 2 : sorted[Math.floor(sorted.length / 2)]);
  const summary = {
    meta,
    steps: stepRows.length,
    frames: frameRows.length,
    scrollFrames: scrollFrames.length,
    stepTargetSha256: sha256(Buffer.from(JSON.stringify(stepRows.map(row => row.target)))),
    stepActualSha256: sha256(Buffer.from(JSON.stringify(stepRows.map(row => row.actual)))),
    frameScrollTopSha256: sha256(Buffer.from(JSON.stringify(frameRows.map(row => row.scrollTop)))),
    frameIntervalMs: {
      n: intervals.length,
      p50: median === null ? null : Math.round(median * 100) / 100,
      p95: percentile(0.95) === null ? null : Math.round(percentile(0.95) * 100) / 100,
      max: sorted.length ? Math.round(sorted.at(-1) * 100) / 100 : null,
      over33ms: intervals.filter(value => value > 33.4).length,
      over50ms: intervals.filter(value => value > 50).length,
    },
    blankFrames: scrollFrames.filter(row => row.visibleCount === 0).length,
    missingFrames: scrollFrames.filter(row => row.visibleCount < Math.max(0, row.visibleEnd - row.visibleStart)).length,
    gapFrames: scrollFrames.filter(row => row.gap === true).length,
    minVisibleCount: scrollFrames.length ? Math.min(...scrollFrames.map(row => row.visibleCount)) : null,
    maxVisibleCount: scrollFrames.length ? Math.max(...scrollFrames.map(row => row.visibleCount)) : null,
    actualStart: stepRows.length ? stepRows[0].actual : null,
    actualEnd: stepRows.length ? stepRows.at(-1).actual : null,
    targetEnd: stepRows.length ? stepRows.at(-1).target : null,
    monotonic: stepRows.every((row, index) => index === 0 || row.actual >= stepRows[index - 1].actual),
    raw: { path: 'scroll.ndjson', bytes: statSync(scrollPath).size, sha256: fileHash(scrollPath) },
  };
  run.scroll = summary;
  return summary;
}

async function stopSampler() {
  if (samplerPid !== null) {
    killTree(samplerPid);
    run.samplerExit = await waitGone(samplerPid, 5000);
    samplerPid = null;
  }
}

async function stopHost() {
  if (host === null) return;
  try {
    const stopped = await control('stop').catch(error => ({ error: error.message }));
    run.shutdown = { stop: stopped, hostExit: await Promise.race([hostExit, sleep(15000).then(() => ({ timeout: true }))]) };
    if (host !== null && host.exitCode === null) killTree(host.pid);
  } catch (error) {
    run.warnings.push(`host cleanup: ${error.message}`);
  }
}

async function main() {
  run.integrity.before = snapshotIntegrity();
  if (run.integrity.before.changed.length > 0) throw Error(`snapshot changed before run: ${run.integrity.before.changed.slice(0, 5)}`);
  phase('run-start', 'controller start', {
    condition: CONDITION, overscan: OVERSCAN, content: CONTENT, intervalMs: INTERVAL_MS,
    idleMs: IDLE_MS, feedCount: FEED_COUNT, feedDelay: FEED_DELAY, feedSettleMs: FEED_SETTLE_MS,
    topSettleMs: TOP_SETTLE_MS, scrollSettleMs: SCROLL_SETTLE_MS, measureMs: MEASURE_MS,
    scrollStepPx: SCROLL_STEP_PX, scrollIntervalMs: SCROLL_INTERVAL_MS,
  });

  await startHost();
  await openSession();
  await startSampler();
  await startShell();
  phase('idle-start', 'idle before opening the session row');
  await sleep(IDLE_MS);
  phase('idle-end', 'idle complete', { page: await pageFacts(debug) });
  await facts('idle-end', { metrics: true });

  await clickSession();
  phase('empty-log-start', 'empty log viewport settled start');
  await sleep(EMPTY_LOG_SETTLE_MS);
  run.states.emptyLog = stateSummary(await logState(debug));
  phase('empty-log-end', 'empty log viewport settled end', { page: await pageFacts(debug) });
  await facts('empty-log-end', { metrics: true });

  const feedStartedAt = Date.now();
  phase('feed-start', 'feed injection start', { count: FEED_COUNT, delayMs: FEED_DELAY, bytes: FEED_COUNT * (CONFIG.input.lineBytes ?? 80), content: CONTENT });
  const feed = await control('feed', { first: 0, count: FEED_COUNT, delay: FEED_DELAY });
  const feedEndedAt = Date.now();
  run.feed = {
    count: FEED_COUNT,
    delayMs: FEED_DELAY,
    bytes: FEED_COUNT * (CONFIG.input.lineBytes ?? 80),
    content: CONTENT,
    startedAt: feedStartedAt,
    endedAt: feedEndedAt,
    elapsedMs: feedEndedAt - feedStartedAt,
    injectedBytes: feed?.injectedBytes ?? null,
    deliveredBytes: feed?.deliveredBytes ?? null,
    queuedChunks: feed?.queuedChunks ?? null,
    lineStyle: feed?.lineStyle ?? null,
  };
  phase('feed-end', 'feed injection complete', run.feed);
  const uiReady = await waitLineCount(FEED_COUNT, 15000);
  if (uiReady.timeout === true) throw Error(`log viewport did not reach ${FEED_COUNT} lines: ${JSON.stringify(stateSummary(uiReady.state))}`);
  run.states.feedUiReady = stateSummary(uiReady.state);
  phase('feed-ui-ready', 'log viewport reflects all injected lines', { waitedMs: uiReady.waitedMs });
  phase('feed-settle-start', 'post-feed settle start');
  await sleep(FEED_SETTLE_MS);
  run.states.feedSettled = stateSummary(await logState(debug));
  phase('feed-settle-end', 'post-feed settle end', { page: await pageFacts(debug) });
  await facts('feed-settle-end', { metrics: true });
  if (uiReady.state.visibleRows?.at(-1)?.index !== FEED_COUNT - 1) {
    run.warnings.push(`feed UI last visible index ${uiReady.state.visibleRows?.at(-1)?.index} != ${FEED_COUNT - 1}`);
  }

  const topReset = await resetTop();
  if (topReset.timeout === true) throw Error(`scrollTop did not settle at top: ${JSON.stringify(stateSummary(topReset.state))}`);
  run.states.topSettled = stateSummary(topReset.state);
  phase('top-settled', 'scrollTop reset to top', { waitedMs: topReset.waitedMs });
  phase('top-measure-start', 'top settled measurement start');
  await sleep(MEASURE_MS);
  run.states.topMeasured = stateSummary(await logState(debug));
  phase('top-measure-end', 'top settled measurement end', { page: await pageFacts(debug) });
  await facts('top-measure-end', { metrics: true });

  const probeInfo = await installScrollProbe();
  if (probeInfo?.error) throw Error(`scroll probe: ${probeInfo.error}`);
  if (probeInfo.lineCount !== FEED_COUNT) throw Error(`probe lineCount ${probeInfo.lineCount} != ${FEED_COUNT}`);
  run.probe = probeInfo;
  phase('scroll-start', 'fixed-step scroll trajectory start', { stepPx: SCROLL_STEP_PX, intervalMs: SCROLL_INTERVAL_MS });
  const scrollResult = await runScrollTrajectory();
  if (scrollResult?.error) throw Error(`scroll trajectory: ${scrollResult.error}`);
  run.scrollTrajectory = scrollResult;
  phase('scroll-end', 'fixed-step scroll trajectory end', scrollResult);
  await sleep(SCROLL_SETTLE_MS);
  run.states.bottomSettled = stateSummary(await logState(debug));
  phase('scroll-measure-start', 'bottom settled measurement start');
  await sleep(MEASURE_MS);
  run.states.bottomMeasured = stateSummary(await logState(debug));
  phase('scroll-measure-end', 'bottom settled measurement end', { page: await pageFacts(debug) });
  await facts('scroll-measure-end', { metrics: true });
  await dumpScrollProbe();

  // 截图在全部计时窗口之后采集，不参与内存/帧统计。
  await screenshot(debug, 'bottom');
  run.states.bottomBeforeScreenshot = stateSummary(await logState(debug));
  await debug.evaluate(`(() => { const el = document.querySelector('[data-dsl-log-session]'); if (el) el.scrollTop = 0; return true; })()`);
  await sleep(SCREENSHOT_SETTLE_MS);
  run.states.topAfterScreenshot = stateSummary(await logState(debug));
  await screenshot(debug, 'top');

  run.integrity.after = snapshotIntegrity();
  run.validation = validateRun();
  phase('run-end', 'measurement complete', { validation: run.validation });
  await facts('run-end', { metrics: true });
  if (run.integrity.after.changed.length > 0) run.warnings.push(`snapshot changed during run: ${run.integrity.after.changed.slice(0, 5)}`);
  if (run.validation.ok !== true) {
    throw Error(`validation failed: ${run.validation.checks.filter(check => check.ok !== true).map(check => check.name).join(', ')}`);
  }
}

function validateRun() {
  const checks = [];
  const add = (name, ok, detail = null) => { checks.push({ name, ok: ok === true, detail }); return ok; };
  add('feed-delivered-1000-lines', run.feed?.deliveredBytes === FEED_COUNT * (CONFIG.input.lineBytes ?? 80) && run.feed?.injectedBytes === FEED_COUNT * (CONFIG.input.lineBytes ?? 80), { feed: run.feed });
  add('feed-ui-line-count', run.states.feedUiReady?.lineCountExpected === FEED_COUNT, { lineCountExpected: run.states.feedUiReady?.lineCountExpected });
  add('top-scrolltop-zero', run.states.topMeasured?.scrollTop === 0, { scrollTop: run.states.topMeasured?.scrollTop });
  add('top-painted-from-zero', run.states.topMeasured?.paintedStart === 0, { paintedStart: run.states.topMeasured?.paintedStart });
  add('top-line-count', run.states.topMeasured?.lineCountExpected === FEED_COUNT, { lineCountExpected: run.states.topMeasured?.lineCountExpected });
  add('bottom-at-end', run.states.bottomMeasured !== null && run.states.bottomMeasured.scrollTop + run.states.bottomMeasured.clientHeight >= run.states.bottomMeasured.scrollHeight - 2, { scrollTop: run.states.bottomMeasured?.scrollTop, clientHeight: run.states.bottomMeasured?.clientHeight, scrollHeight: run.states.bottomMeasured?.scrollHeight });
  add('bottom-painted-to-end', run.states.bottomMeasured?.paintedEnd === FEED_COUNT, { paintedEnd: run.states.bottomMeasured?.paintedEnd });
  add('bottom-last-visible', run.states.bottomMeasured?.visibleRows?.at(-1)?.index === FEED_COUNT - 1, { lastVisible: run.states.bottomMeasured?.visibleRows?.at(-1)?.index });
  add('scroll-completed', run.scrollTrajectory?.completed === true && run.scrollTrajectory?.actualEnd >= run.scrollTrajectory?.max - 1, { completed: run.scrollTrajectory?.completed, actualEnd: run.scrollTrajectory?.actualEnd, max: run.scrollTrajectory?.max });
  add('scroll-monotonic', run.scroll?.monotonic === true, { monotonic: run.scroll?.monotonic });
  add('snapshot-integrity-before', run.integrity.before?.changed?.length === 0, run.integrity.before);
  add('snapshot-integrity-after', run.integrity.after?.changed?.length === 0, run.integrity.after);
  return { ok: checks.every(check => check.ok === true), checks };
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
      run.shellExit = await waitGone(shellPid, 10000);
    }
  } catch (error) { run.warnings.push(`shell cleanup: ${error.message}`); }
  try { await stopHost(); } catch (error) { run.warnings.push(`host cleanup outer: ${error.message}`); }
  try { await stopSampler(); } catch (error) { run.warnings.push(`sampler cleanup outer: ${error.message}`); }
  if (run.integrity.after === undefined) run.integrity.after = snapshotIntegrity();
  run.finishedAt = nowIso();
  run.samples.lines = countLines(samplesPath);
  run.samples.sha256 = existsSync(samplesPath) ? fileHash(samplesPath) : null;
  run.samples.bytes = existsSync(samplesPath) ? statSync(samplesPath).size : 0;
  if (run.samples.lines > 0) {
    const lines = readFileSync(samplesPath, 'utf8').trimEnd().split('\n');
    run.samples.firstAt = JSON.parse(lines[0]).at;
    run.samples.lastAt = JSON.parse(lines[lines.length - 1]).at;
  }
  writeFileSync(join(runDir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  writeFileSync(join(runDir, 'log-states.json'), `${JSON.stringify({
    schema: 'skylight-gpu-log-viewport-states/1',
    runTag,
    condition: CONDITION,
    overscan: OVERSCAN,
    content: CONTENT,
    states: run.states,
  }, null, 2)}\n`);
  try { rmSync(home, { recursive: true, force: true }); run.homeRemoved = true; } catch (error) { run.homeRemoved = false; run.warnings.push(`home cleanup: ${error.message}`); }
  console.log(JSON.stringify({
    runTag, runDir, exitCode,
    validation: run.validation,
    samples: run.samples,
    scroll: run.scroll === null ? null : {
      frames: run.scroll.scrollFrames, p50: run.scroll.frameIntervalMs.p50, p95: run.scroll.frameIntervalMs.p95,
      blanks: run.scroll.blankFrames, missing: run.scroll.missingFrames, gaps: run.scroll.gapFrames,
      steps: run.scroll.steps, actualEnd: run.scroll.actualEnd, max: run.scrollTrajectory?.max,
    },
    errors: run.errors.length, warnings: run.warnings.length,
  }));
  process.exit(exitCode);
}

function countLines(path) {
  if (!existsSync(path)) return 0;
  const text = readFileSync(path, 'utf8');
  return text === '' ? 0 : text.trimEnd().split('\n').length;
}
