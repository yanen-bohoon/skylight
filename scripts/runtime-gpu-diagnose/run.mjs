#!/usr/bin/env node
// GPU 内存专项诊断：单次运行执行器（Windows Node）。
// 复用 runtime-perf 的隔离 Host/壳/模拟串口；本文件只编排采样、阶段、CDP 对照与落盘。
import { fork, spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir, cpus, totalmem, release } from 'node:os';
import { resolve, join, dirname, basename } from 'node:path';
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
const DIAG = CONFIG.gpuDiagnose ?? {};
const LABEL = option('label', 'B');
const SNAPSHOT = resolve(option('snapshot', ''));
const MODE = option('mode', 'cold');
const OBSERVER = option('observer', 'sampler');
const OUT = resolve(option('out', join(SCRIPT_ROOT, '..', '..', 'deliverables', 'evidence', 'runtime-gpu-diagnose', `${LABEL}-${MODE}`)));
const RUNTIME_PERF = resolve(option('runtime-perf', join(SCRIPT_ROOT, '..', 'runtime-perf')));
const INTERVAL_MS = Number(option('interval', CONFIG.sampling?.intervalMs ?? 500));
const IDLE_MS = Number(option('idle-ms', CONFIG.sampling?.idleMs ?? 30000));
const POST_MS = Number(option('post-ms', CONFIG.sampling?.postFeedMs ?? 60000));
const OPEN_SETTLE_MS = Number(option('open-settle-ms', CONFIG.sampling?.openSettleMs ?? 2000));
const FEED_COUNT = Number(option('feed-count', 1000));
const FEED_DELAY = Number(option('feed-delay', DIAG.phases?.feedDelayMs ?? 2));
const HIDE_NAME = option('hide', '');
const HIDE_AT = option('hide-at', 'start');
const EXTRA_SWITCH = option('switch', '');
const FORCE_CONTENT = option('set-content', '');
const REPEAT_TAG = option('tag', '');
const RUN_NAME = option('run-name', '');
const SESSION_NAME = option('session-name', 'GPU diag simulated serial');
const NOTES = option('notes', '');
const BLANK_BODY = option('blank-body', '');
const FACT_INTERVAL_MS = Number(option('facts-interval', CONFIG.sampling?.factsIntervalMs ?? 1000));
const SCREENSHOT_EVERY_MS = Number(option('screenshot-every', DIAG.phases?.observerScreenshotEveryMs ?? 5000));
const EFFECTIVE_INTERVAL_MS = OBSERVER === 'off' ? Math.max(INTERVAL_MS, 2000) : INTERVAL_MS;
const HIDE_AFTER = option('hide-after', '');
const FEED2_COUNT = Number(option('feed2-count', 0));
const FEED2_DELAY = Number(option('feed2-delay', 0));

assert.ok(['A', 'B'].includes(LABEL), '--label A|B');
assert.ok(SNAPSHOT !== '', '--snapshot <dir> required');
assert.ok(['cold', 'session-empty', 'log', 'blank', 'reopen', 'hide'].includes(MODE), '--mode cold|session-empty|log|blank|reopen|hide');
assert.ok(['full', 'sampler', 'off'].includes(OBSERVER), '--observer full|sampler|off');
const marker = JSON.parse(readFileSync(join(SNAPSHOT, '.baseline-source.json'), 'utf8'));
assert.equal(marker.label, LABEL);
const versionMarker = JSON.parse(readFileSync(join(SNAPSHOT, 'version-marker.json'), 'utf8'));
const variantInfo = existsSync(join(SNAPSHOT, 'variant.json')) ? JSON.parse(readFileSync(join(SNAPSHOT, 'variant.json'), 'utf8')) : null;
const variantModifiedPaths = variantInfo !== null && variantInfo.windowHtmlSha256Before !== variantInfo.windowHtmlSha256After ? ['shell/window.html'] : [];

const ELECTRON = option('electron', process.env.GPU_DIAG_ELECTRON || require('electron'));
const FIXTURE = join(RUNTIME_PERF, 'fixture.mjs');
assert.ok(existsSync(FIXTURE), `runtime-perf fixture not found: ${FIXTURE} (use --runtime-perf)`);
const SAMPLER = join(SCRIPT_ROOT, 'sampler.ps1');
const SHELL_PROBE = join(SCRIPT_ROOT, 'shell-probe.mjs');
const BLANK_MAIN = join(SCRIPT_ROOT, 'blank-main.mjs');
const TOKEN_HEADER_MODULE = join(SNAPSHOT, 'host/protocol.js');

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
const nowIso = () => new Date().toISOString();
const fileHash = path => sha256(readFileSync(path));
const HOST_ENGINE = CONFIG.hostEngine ?? 'electron';
const PROJECT = CONFIG.project;
const LINE_BYTES = CONFIG.input.lineBytes;

const home = mkdtempSync(join(tmpdir(), `skylight-retest-round-gpu-diag-${LABEL}-${MODE}-`));
assert.ok(/skylight-retest-round-/.test(home), `home prefix mismatch: ${home}`);
const runTag = RUN_NAME !== ''
  ? RUN_NAME
  : `${LABEL}-${MODE}${HIDE_NAME ? `-hide-${HIDE_NAME}` : ''}${EXTRA_SWITCH ? `-${EXTRA_SWITCH}` : ''}${REPEAT_TAG ? `-${REPEAT_TAG}` : ''}`;
const runDir = join(OUT, runTag);
assert.ok(!existsSync(runDir), `output already exists: ${runDir}`);
mkdirSync(runDir, { recursive: true });
mkdirSync(join(runDir, 'facts'), { recursive: true });
mkdirSync(join(runDir, 'screenshots'), { recursive: true });
const samplesPath = join(runDir, 'samples.ndjson');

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

const switches = [];
if (EXTRA_SWITCH !== '') switches.push({ name: EXTRA_SWITCH });

const run = {
  schema: 'skylight-gpu-diagnose-run/1',
  runTag,
  mode: MODE,
  observer: OBSERVER,
  label: LABEL,
  startedAt: nowIso(),
  finishedAt: null,
  config: { path: CONFIG_PATH, sha256: fileHash(CONFIG_PATH), gpuDiagnose: DIAG, sampling: CONFIG.sampling },
  snapshot: {
    path: SNAPSHOT,
    label: marker.label,
    windowHtmlSha256: fileHash(join(SNAPSHOT, 'shell/window.html')),
    variant: variantInfo,
    commit: marker.commit,
    tree: marker.tree,
    archiveSha256: marker.archiveSha256,
    createdAt: marker.createdAt,
    files: marker.fileCount,
    versionMarker,
  },
  runtimePerf: { root: RUNTIME_PERF, fixtureSha256: fileHash(FIXTURE) },
  scripts: ['run.mjs', 'shell-probe.mjs', 'blank-main.mjs', 'probe-common.mjs', 'sampler.ps1'].map(name => ({
    name,
    sha256: fileHash(join(SCRIPT_ROOT, name)),
  })),
  electron: { exe: ELECTRON, packageElectron: readElectronVersion(), skylightPackageVersion: versionMarker.packageVersion ?? null },
  environment: collectEnvironment(),
  launch: {
    electronExe: ELECTRON,
    fixture: FIXTURE,
    shellProbe: SHELL_PROBE,
    blankMain: BLANK_MAIN,
    env: {
      SKYLIGHT_HOME: home,
      USERPROFILE: home,
      APPDATA: env.APPDATA,
      LOCALAPPDATA: env.LOCALAPPDATA,
      TEMP: home,
      TMP: home,
      SKYLIGHT_ALLOWED_PROJECTS: PROJECT,
    },
    switches,
    forceContent: FORCE_CONTENT || null,
    blankBody: BLANK_BODY || null,
  },
  home,
  phases: [],
  facts: [],
  screenshots: [],
  observerState: {},
  feed: null,
  session: null,
  errors: [],
  warnings: [],
  samples: { path: 'samples.ndjson', intervalMs: EFFECTIVE_INTERVAL_MS, requestedIntervalMs: INTERVAL_MS, lines: 0 },
  integrity: {},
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
      if (events.length > 400000) events.splice(0, 100000);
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

async function startMemoryTrace(browser) {
  await browser.send('Tracing.start', {
    transferMode: 'ReportEvents',
    traceConfig: {
      includedCategories: ['-*', 'disabled-by-default-memory-infra', 'memory-infra'],
      memoryDumpConfig: {
        triggers: [{ trigger_name: 'gpu_diag', trigger_type: 'PERIODIC', periodic_interval_ms: 1000 }],
      },
    },
  });
}

async function stopMemoryTrace(browser, name) {
  const before = browser.events.length;
  await browser.send('Tracing.end');
  for (let i = 0; i < 100; i++) {
    if (browser.events.some((event, index) => index >= before && event.method === 'Tracing.tracingComplete')) break;
    await sleep(100);
  }
  const collected = [];
  for (const event of browser.events.slice(before)) {
    if (event.method === 'Tracing.dataCollected') collected.push(...(event.params?.value ?? []));
  }
  const path = join(runDir, 'trace', `${name}.json`);
  mkdirSync(join(runDir, 'trace'), { recursive: true });
  writeFileSync(path, JSON.stringify({ name, at: Date.now(), events: collected }));
  run.traces = [...(run.traces ?? []), { name, path: `trace/${name}.json`, events: collected.length, bytes: statSync(path).size, sha256: fileHash(path) }];
  return collected.length;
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
      const summary = {
        at: body.at,
        phase: phaseName,
        path: `facts/${safeName}.json`,
        sha256: fileHash(path),
        display: body.display?.primary,
        windows: body.windows,
        gpuFeatureStatus: body.gpu?.featureStatus,
        gpuInfoAvailable: body.gpu?.info !== null && body.gpu?.info !== undefined,
        gpuInfoError: body.gpu?.infoError,
        metrics: metrics ? body.metrics : undefined,
      };
      run.facts.push(summary);
      return body;
    } catch {
      await sleep(100);
    }
  }
  run.warnings.push(`facts unavailable at ${phaseName}`);
  return null;
}

function pageFacts(debug) {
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
    logRows: document.querySelectorAll('[data-dsl-log-row], [data-sh-log-row]').length,
    deviceStatus: document.querySelectorAll('[data-sh-device-status], .sh-device-status').length
  })`);
}

async function domOutline(debug) {
  try {
    return await debug.evaluate(`(() => {
      const out = [];
      const walk = (el, depth) => {
        if (depth > 4 || out.length > 400) return;
        const r = el.getBoundingClientRect();
        const attrs = {};
        for (const attr of Array.from(el.attributes || [])) {
          if (attr.name.startsWith('data-') || attr.name === 'class' || attr.name === 'id') attrs[attr.name] = String(attr.value).slice(0, 160);
        }
        out.push({ tag: el.tagName, depth, rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], attrs, text: (el.children.length === 0 ? (el.textContent || '').trim().slice(0, 60) : '') });
        for (const child of Array.from(el.children || [])) walk(child, depth + 1);
      };
      if (document.body) walk(document.body, 0);
      return out;
    })()`);
  } catch (error) {
    return { error: String(error) };
  }
}

async function captureLayers(debug) {
  try {
    debug.events.length = 0;
    await debug.send('LayerTree.enable');
    try { await debug.evaluate(`document.documentElement.style.setProperty('--gpu-diag-probe', String(Date.now())); true`); } catch {}
    await sleep(1200);
    const change = [...debug.events].reverse().find(event => event.method === 'LayerTree.layerTreeDidChange');
    const layers = change?.params?.layers ?? [];
    const rows = [];
    for (const layer of layers) {
      let reasons = null;
      try {
        reasons = await debug.send('LayerTree.compositingReasons', { layerId: layer.layerId });
      } catch {}
      let node = null;
      if (Number.isInteger(layer.backendNodeId) && layer.backendNodeId > 0) {
        try {
          const described = await debug.send('DOM.describeNode', { backendNodeId: layer.backendNodeId });
          node = { nodeName: described.node?.nodeName, attributes: described.node?.attributes };
        } catch {}
      }
      rows.push({ ...layer, reasons, node });
    }
    try { await debug.send('LayerTree.disable'); } catch {}
    return { layerCount: rows.length, layers: rows };
  } catch (error) {
    return { error: String(error) };
  }
}

async function styleScan(debug) {
  try {
    return await debug.evaluate(`(() => {
      const describe = (selector, el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          selector, tag: el.tagName, className: String(el.className).slice(0, 160),
          rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
          offset: [el.offsetWidth, el.offsetHeight], client: [el.clientWidth, el.clientHeight], scroll: [el.scrollWidth, el.scrollHeight],
          background: cs.backgroundImage === 'none' ? cs.backgroundColor : cs.backgroundImage.slice(0, 160),
          boxShadow: cs.boxShadow, filter: cs.filter, backdropFilter: cs.backdropFilter, transform: cs.transform,
          willChange: cs.willChange, opacity: cs.opacity, borderRadius: cs.borderRadius, overflow: cs.overflow,
          position: cs.position, zIndex: cs.zIndex, contain: cs.contain, contentVisibility: cs.contentVisibility,
          isolation: cs.isolation, mixBlendMode: cs.mixBlendMode, clipPath: cs.clipPath, mask: cs.mask,
          animation: cs.animationName, transition: cs.transitionProperty, display: cs.display,
          font: cs.font, color: cs.color, childCount: el.children.length,
        };
      };
      const rows = [];
      const selectors = ['body', '.sh-root', '.sh-topbar', '.sh-sidebar', '.sh-sidebar-body', '.sh-device-drawer', '.sh-device-panel', '.sh-content', '.dsl-panel', '.dsl-panel-inner', '[data-sh-device-status]'];
      for (const selector of selectors) {
        for (const el of Array.from(document.querySelectorAll(selector))) rows.push(describe(selector, el));
      }
      const root = document.querySelector('[data-sh-device-status]');
      if (root) {
        let cursor = root;
        const ancestors = [];
        while (cursor && cursor !== document.documentElement) { ancestors.push(cursor); cursor = cursor.parentElement; }
        rows.push(...ancestors.map(el => ({ ...describe('ancestor', el), path: el === root ? 'root' : '' })));
        const walk = (el, depth, path) => {
          if (depth > 4) return;
          for (let index = 0; index < el.children.length; index++) {
            const child = el.children[index];
            rows.push({ ...describe('device-descendant', child), depth, path: path + '/' + index });
            walk(child, depth + 1, path + '/' + index);
          }
        };
        walk(root, 0, '');
      }
      return rows;
    })()`);
  } catch (error) {
    return { error: String(error) };
  }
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
    const entry = { name, kind: 'cdp-page-capture', path: `screenshots/${name}-cdp.png`, bytes: buffer.length, sha256: sha256(buffer), png: pngSize(buffer), at: Date.now() };
    run.screenshots.push(entry);
    return entry;
  } catch (error) {
    run.warnings.push(`cdp screenshot ${name}: ${error.message}`);
    return null;
  }
}

function osScreenshot(pid, name) {
  const file = join(runDir, 'screenshots', `${name}-os.png`).replaceAll("'", "''");
  const code = `
[Console]::OutputEncoding=[Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Drawing;
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class GpuDiagRect { [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; } [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect); }';
$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;
if(-not $p){ '{"ok":false,"reason":"process-gone"}'; exit 0 }
$h=$p.MainWindowHandle;
if($h -eq [IntPtr]::Zero){ '{"ok":false,"reason":"no-main-window"}'; exit 0 }
$r=New-Object GpuDiagRect+RECT;
if(-not [GpuDiagRect]::GetWindowRect($h,[ref]$r)){ '{"ok":false,"reason":"get-window-rect-failed"}'; exit 0 }
$w=$r.Right-$r.Left; $hh=$r.Bottom-$r.Top;
if($w -le 0 -or $hh -le 0){ '{"ok":false,"reason":"empty-rect"}'; exit 0 }
$bmp=New-Object System.Drawing.Bitmap $w,$hh;
$g=[System.Drawing.Graphics]::FromImage($bmp);
$g.CopyFromScreen($r.Left,$r.Top,0,0,$bmp.Size);
$bmp.Save('${file}',[System.Drawing.Imaging.ImageFormat]::Png);
$g.Dispose(); $bmp.Dispose();
'{"ok":true,"width":' + $w + ',"height":' + $hh + '}'
`;
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 }).trim();
    const facts = JSON.parse(output);
    run.screenshots.push({ name, kind: 'os-window-capture', path: `screenshots/${name}-os.png`, ...facts, at: Date.now() });
    return facts;
  } catch (error) {
    run.warnings.push(`os screenshot ${name}: ${error.message}`);
    return { ok: false, reason: error.message };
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

function snapshotIntegrity() {
  const changed = marker.files.filter(row => {
    if (variantModifiedPaths.includes(row.path)) return false;
    try { return fileHash(join(SNAPSHOT, row.path)) !== row.sha256; } catch { return true; }
  }).map(row => row.path);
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
let factsPort = null;
let extraWs = null;
let observerTimer = null;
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
    env: HOST_ENGINE === 'electron' ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
    execPath: HOST_ENGINE === 'electron' ? ELECTRON : process.execPath,
    execArgv: [],
    cwd: SNAPSHOT,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  host.stderr.on('data', chunk => { if (stderr.length < 200000) stderr += chunk.toString('utf8'); });
  hostExit = new Promise(resolvePromise => host.once('exit', (code, signal) => resolvePromise({ code, signal, at: Date.now() })));
  discovery = await timed(new Promise((resolvePromise, reject) => {
    host.on('message', message => {
      if (message.ready) resolvePromise(message);
      else if (message.event) run.observerState.hostEvents = [...(run.observerState.hostEvents ?? []), message];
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
    url: discovery.url,
    port: discovery.port,
    versions: discovery.versions,
    version: discovery.version,
    home: discovery.home,
    stderrTail: '',
  };
  phase('host-ready', 'Host fixture ready', { hostPid: discovery.pid, hostReadyMs: discovery.hostReadyMs });
}

async function openSession() {
  const response = await httpRequest('/rpc', {
    headers: { 'content-type': 'application/json', 'x-skylight-token': rootToken },
    body: JSON.stringify({
      action: 'serial.open',
      params: { path: 'BENCH-SIMULATED', baudRate: 921600, projectKey: PROJECT, name: SESSION_NAME },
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
    '-IntervalMs', String(EFFECTIVE_INTERVAL_MS),
    '-DurationSec', String(Math.ceil((IDLE_MS + POST_MS + 180000) / 1000)),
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
  phase('sampler-start', 'PowerShell sampler emitted first sample', { samplerPid, intervalMs: EFFECTIVE_INTERVAL_MS, requestedIntervalMs: INTERVAL_MS });
  await sleep(Math.min(1500, INTERVAL_MS * 2));
}

async function startShell(kind, userDataSuffix = 'ud') {
  const debugPort = await freePort();
  factsPort = await freePort();
  const userData = join(home, userDataSuffix);
  const main = kind === 'blank' ? BLANK_MAIN : SHELL_PROBE;
  const child = spawn(ELECTRON, [
    main,
    `--user-data-dir=${userData}`,
    `--remote-debugging-port=${debugPort}`,
  ], {
    env: {
      ...env,
      GPU_DIAG_FACTS_PORT: String(factsPort),
      GPU_DIAG_SWITCHES: JSON.stringify(switches),
      ...(FORCE_CONTENT ? { GPU_DIAG_SET_CONTENT: FORCE_CONTENT } : {}),
      ...(kind === 'blank' ? { GPU_DIAG_BLANK: JSON.stringify(blankOptions()) } : {}),
      ...(kind === 'blank' && BLANK_BODY !== '' ? { GPU_DIAG_BLANK_BODY_FILE: resolve(BLANK_BODY) } : {}),
    },
    cwd: SNAPSHOT,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  const stderrPath = join(runDir, `shell-stderr-${userDataSuffix}.log`);
  child.stderr.on('data', chunk => {
    if (stderr.length < 200000) stderr += chunk.toString('utf8');
    try { appendFileSync(stderrPath, chunk); } catch {}
  });
  child.once('exit', (code, signal) => {
    run.shellExits = [...(run.shellExits ?? []), { pid: child.pid, code, signal, at: Date.now(), userDataSuffix }];
  });
  shell = child;
  shellPid = child.pid;
  const startedAt = performance.now();
  phase('shell-spawn', `${kind} shell spawned`, { pid: shellPid, debugPort, factsPort, userData: `<home>/${userDataSuffix}`, switches });

  const chain = await cdp(debugPort);
  debug = chain;
  try { browser = await browserCdp(debugPort); } catch (error) { run.warnings.push(`browser CDP unavailable: ${error.message}`); }
  let mounted = false;
  for (let i = 0; i < 400; i++) {
    if (kind === 'blank') { mounted = await debug.evaluate(`document.readyState === 'complete'`); }
    else { mounted = await debug.evaluate(`!!document.querySelector('[data-sh-tree-mount]')`); }
    if (mounted) break;
    await sleep(100);
  }
  if (!mounted) throw Error('frontend mount timeout');
  const mountedMs = performance.now() - startedAt;
  phase('first-mount', 'frontend mount / DOM ready', { mountedMs, pid: shellPid });

  let ready = false;
  if (kind !== 'blank') {
    for (let i = 0; i < 200; i++) {
      ready = await debug.evaluate(`document.readyState === 'complete' && Array.from(document.scripts).some(script => script.src.endsWith('/client.js'))`);
      if (ready) break;
      await sleep(100);
    }
    if (!ready) throw Error('client.js load timeout');
    phase('frontend-ready', 'client.js loaded', { readyMs: performance.now() - startedAt });
  } else {
    ready = true;
    phase('frontend-ready', 'blank document complete', { readyMs: performance.now() - startedAt });
  }
  try { await debug.send('Page.bringToFront'); } catch {}
  await sleep(250);
  const page = await pageFacts(debug);
  run.observerState.pageAtReady = page;
  run.observerState.domAtReady = await domOutline(debug);
  const ff = await facts('ready', { metrics: false });
  if (ff !== null) {
    const win = ff.windows?.find(row => row.visible) ?? ff.windows?.[0] ?? null;
    run.observerState.window = win;
    if (win !== null && FORCE_CONTENT === '' && (win.contentBounds?.width !== 1280 || win.contentBounds?.height !== 820)) {
      run.warnings.push(`contentBounds ${JSON.stringify(win.contentBounds)} != 1280x820`);
    }
    if (page?.devicePixelRatio !== 1) run.warnings.push(`devicePixelRatio ${page?.devicePixelRatio} != 1`);
  }
  return { debug, debugPort, mountedMs, page, ready };
}

function blankOptions() {
  return {
    width: DIAG.window?.width ?? 1280,
    height: DIAG.window?.height ?? 820,
    backgroundColor: DIAG.window?.backgroundColor ?? '#101418',
    titleBarOverlay: DIAG.window?.titleBarOverlay,
  };
}

async function clickSessionIfNeeded() {
  if (session === null) return;
  const rows = await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).map(element => element.textContent)`);
  const clicked = await debug.evaluate(`(() => { const row = Array.from(document.querySelectorAll('[data-sh-tree-row]')).find(element => element.textContent.includes(${JSON.stringify(SESSION_NAME)})); if (!row) return false; row.click(); return true; })()`);
  run.observerState.treeRows = rows;
  run.observerState.clicked = clicked;
  if (!clicked) run.warnings.push('session tree row not found for click');
  await sleep(OPEN_SETTLE_MS);
  await facts('session-open');
  phase('session-open', 'session row clicked', { clicked, rows });
}

async function hideComponents(mode) {
  const selector = DIAG.hideSelectors?.[HIDE_NAME] ?? HIDE_NAME;
  if (!selector) throw Error(`unknown hide selector: ${HIDE_NAME}`);
  const css = `${selector.split(',').map(part => part.trim()).filter(Boolean).map(part => `${part}{display:none !important}`).join('\n')}`;
  if (mode === 'start') {
    await debug.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => { const style = document.createElement('style'); style.id = 'gpu-diag-hide'; style.textContent = ${JSON.stringify(css)}; document.documentElement.appendChild(style); })();`,
    });
    await debug.send('Page.reload', { ignoreCache: true });
    for (let i = 0; i < 400; i++) {
      const ok = await debug.evaluate(`document.readyState === 'complete' && !!document.querySelector('[data-sh-tree-mount]')`);
      if (ok) break;
      await sleep(100);
    }
    await sleep(1000);
  } else {
    await debug.evaluate(`(() => { let style = document.getElementById('gpu-diag-hide'); if (!style) { style = document.createElement('style'); style.id = 'gpu-diag-hide'; document.documentElement.appendChild(style); } style.textContent = ${JSON.stringify(css)}; document.body.getBoundingClientRect(); return true; })()`);
    await sleep(3000);
  }
  const matched = await debug.evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  run.observerState.hide = { name: HIDE_NAME, selector, css, mode, matched };
  phase(`hide-${mode}`, `hid ${HIDE_NAME} (${matched} elements)`, { selector, matched });
  await facts(`hide-${mode}`);
  await screenshot(debug, `hide-${mode}`);
}

async function injectMutationObserver() {
  await debug.evaluate(`(() => { window.__gpuDiag = { mutations: 0, added: 0, removed: 0 }; const observer = new MutationObserver(list => { window.__gpuDiag.mutations += list.length; for (const item of list) { window.__gpuDiag.added += item.addedNodes.length; window.__gpuDiag.removed += item.removedNodes.length; } }); observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true }); window.__gpuDiag.observer = observer; return true; })()`);
  run.observerState.mutationObserver = true;
}

async function startExtraWs() {
  try {
    const protocol = await import(pathToFileURL(TOKEN_HEADER_MODULE).href);
    const wsUrl = discovery.url.replace('http', 'ws') + `${protocol.SERIAL_LOG_STREAM_PATH}?token=${encodeURIComponent(rootToken)}&sessionId=${encodeURIComponent(session.id)}`;
    extraWs = new WebSocket(wsUrl);
    run.observerState.extraWs = { url: `<host>${protocol.SERIAL_LOG_STREAM_PATH}`, frames: 0, bytes: 0 };
    extraWs.on('message', data => { run.observerState.extraWs.frames += 1; run.observerState.extraWs.bytes += data.length; });
    extraWs.on('error', error => run.warnings.push(`extra ws: ${error.message}`));
  } catch (error) {
    run.warnings.push(`extra ws unavailable: ${error.message}`);
  }
}

function startPeriodicFacts() {
  if (OBSERVER !== 'full') return;
  observerTimer = setInterval(async () => {
    try {
      if (debug === null) return;
      const page = await pageFacts(debug);
      const line = { at: Date.now(), page, mutation: await debug.evaluate('window.__gpuDiag ? {mutations: window.__gpuDiag.mutations, added: window.__gpuDiag.added, removed: window.__gpuDiag.removed} : null').catch(() => null) };
      run.observerState.periodic = [...(run.observerState.periodic ?? []), line].slice(-2000);
    } catch {}
  }, Math.max(500, FACT_INTERVAL_MS));
}

async function main() {
  run.integrity.before = snapshotIntegrity();
  if (run.integrity.before.changed.length > 0) throw Error(`snapshot changed before run: ${run.integrity.before.changed.slice(0, 5)}`);
  phase('run-start', 'controller start', { mode: MODE, observer: OBSERVER, intervalMs: EFFECTIVE_INTERVAL_MS, requestedIntervalMs: INTERVAL_MS, idleMs: IDLE_MS, postMs: POST_MS, feedCount: FEED_COUNT, feedDelay: FEED_DELAY, hide: HIDE_NAME, hideAt: HIDE_AT, switch: EXTRA_SWITCH, notes: NOTES });

  if (MODE === 'blank') {
    await startSampler();
    const started = await startShell('blank');
    debug = started.debug;
    phase('idle-start');
    await sleep(IDLE_MS);
    await facts('idle-end', { metrics: true });
    phase('idle-end', 'idle window complete', { page: await pageFacts(debug) });
    if (OBSERVER === 'full') await screenshot(debug, 'idle-end');
  } else {
    await startHost();
    if (MODE === 'log' || MODE === 'session-empty' || (MODE === 'hide' && flag('open-session')) || (MODE === 'reopen' && flag('open-session'))) await openSession();
    await startSampler();
    const started = await startShell('product');
    debug = started.debug;
    if (OBSERVER === 'full') {
      await injectMutationObserver();
      if (session !== null) await startExtraWs();
      startPeriodicFacts();
    }

    if (MODE === 'hide' && HIDE_AT === 'start') {
      await hideComponents('start');
    }

    phase('idle-start', 'first window idle start', { page: await pageFacts(debug) });
    let preIdleSleep = 0;
    if (flag('screenshot-mid')) {
      await sleep(3000);
      await screenshot(debug, 'idle-mid');
      preIdleSleep = 3000;
    }
    const remainingIdle = Math.max(0, IDLE_MS - preIdleSleep);
    let traced = false;
    if (flag('trace') && browser !== null) {
      try { await startMemoryTrace(browser); phase('trace-start', 'memory-infra tracing started'); traced = true; }
      catch (error) { run.warnings.push(`trace start: ${error.message}`); }
    }
    if (traced) {
      await sleep(Math.min(3500, remainingIdle));
      try { const count = await stopMemoryTrace(browser, 'idle'); phase('trace-end', 'memory-infra tracing stopped', { events: count }); }
      catch (error) { run.warnings.push(`trace stop: ${error.message}`); }
      await sleep(Math.max(0, remainingIdle - 3500));
    } else {
      await sleep(remainingIdle);
    }
    await facts('idle-stable', { metrics: true });
    phase('idle-end', 'first window idle stable', { page: await pageFacts(debug) });
    run.observerState.domAtIdle = await domOutline(debug);
    run.observerState.styleAtIdle = await styleScan(debug);
    if (flag('layers')) run.observerState.layersAtIdle = await captureLayers(debug);
    if (OBSERVER === 'full' || flag('screenshots')) await screenshot(debug, 'idle-end');

    if (MODE === 'hide' && HIDE_AT === 'after-idle') {
      await hideComponents('after-idle');
      await sleep(5000);
      await facts('hide-after-idle-end', { metrics: true });
      phase('hide-after-idle-end', 'post-hide idle', { page: await pageFacts(debug) });
    }

    if (session !== null && (MODE === 'session-empty' || MODE === 'log' || (MODE === 'hide' && flag('open-session')) || (MODE === 'reopen' && flag('open-session')))) {
      await clickSessionIfNeeded();
      phase('session-empty', 'session open before feed', { page: await pageFacts(debug) });
      if (MODE === 'log' || (MODE === 'hide' && HIDE_AT !== 'start')) {
        await facts('session-empty-metrics', { metrics: true });
      }
    }

    if (MODE === 'hide' && HIDE_AT !== 'start') {
      await hideComponents(HIDE_AT);
    }

    if (MODE === 'log') {
      const feedStartedAt = Date.now();
      phase('feed-start', 'feed injection start', { count: FEED_COUNT, delayMs: FEED_DELAY, bytes: FEED_COUNT * LINE_BYTES });
      const feed = await control('feed', { first: 0, count: FEED_COUNT, delay: FEED_DELAY });
      const feedEndedAt = Date.now();
      run.feed = {
        count: FEED_COUNT,
        delayMs: FEED_DELAY,
        bytes: FEED_COUNT * LINE_BYTES,
        startedAt: feedStartedAt,
        endedAt: feedEndedAt,
        elapsedMs: feedEndedAt - feedStartedAt,
        injectedBytes: feed?.injectedBytes ?? null,
        deliveredBytes: feed?.deliveredBytes ?? null,
        queuedChunks: feed?.queuedChunks ?? null,
      };
      phase('feed-end', 'feed injection complete', run.feed);
      await sleep(CONFIG.gpuDiagnose?.phases?.settleAfterFeedMs ?? 2000);
      await facts('feed-settle', { metrics: true });
      phase('feed-settle', 'post-feed settle', { page: await pageFacts(debug) });
      if (OBSERVER === 'full') await screenshot(debug, 'feed-settle');
      if (FEED2_COUNT > 0) {
        const burstStartedAt = Date.now();
        phase('feed2-start', 'second feed (burst) start', { count: FEED2_COUNT, delayMs: FEED2_DELAY, first: FEED_COUNT });
        const burst = await control('feed', { first: FEED_COUNT, count: FEED2_COUNT, delay: FEED2_DELAY });
        const burstEndedAt = Date.now();
        run.feed2 = {
          count: FEED2_COUNT, delayMs: FEED2_DELAY, first: FEED_COUNT,
          startedAt: burstStartedAt, endedAt: burstEndedAt, elapsedMs: burstEndedAt - burstStartedAt,
          injectedBytes: burst?.injectedBytes ?? null, deliveredBytes: burst?.deliveredBytes ?? null,
        };
        phase('feed2-end', 'second feed complete', run.feed2);
        await sleep(CONFIG.gpuDiagnose?.phases?.settleAfterFeedMs ?? 2000);
        await facts('feed2-settle', { metrics: true });
        phase('feed2-settle', 'post-burst settle', { page: await pageFacts(debug) });
      }
      phase('hold-start', 'hold after feed');
      await sleep(POST_MS);
      await facts('hold-end', { metrics: true });
      phase('hold-end', `held ${POST_MS}ms after feed`, { page: await pageFacts(debug) });
    }

    if (MODE === 'reopen') {
      const windows = [];
      windows.push({ index: 1, pid: shellPid, page: await pageFacts(debug) });
      const reopenIdle = Number(option('reopen-idle-ms', DIAG.phases?.reopenIdleMs ?? 20000));
      for (let index = 2; index <= (DIAG.controls?.reopenWindows ?? 3); index++) {
        phase(`reopen-kill-${index - 1}-begin`, 'killing shell before reopen', { pid: shellPid });
        killTree(shellPid);
        await waitGone(shellPid, 10000);
        phase(`reopen-kill-${index - 1}`, 'shell killed before reopen');
        const restarted = await startShell('product', 'ud');
        debug = restarted.debug;
        phase(`reopen-${index}-start`, 'reopened window idle start', { pid: shellPid, page: await pageFacts(debug) });
        await sleep(reopenIdle);
        await facts(`reopen-${index}-stable`, { metrics: true });
        phase(`reopen-${index}-end`, 'reopened window idle end', { pid: shellPid, page: await pageFacts(debug) });
        windows.push({ index, pid: shellPid, page: await pageFacts(debug) });
        if (OBSERVER === 'full') await screenshot(debug, `reopen-${index}`);
      }
      run.observerState.reopenWindows = windows;
    }
  }

  // 结束取证：窗口/截图/事实在收尾阶段采集，不进入上面的测量窗口。
  if (debug !== null) {
    await facts('run-end', { metrics: true });
    if (OBSERVER !== 'off') {
      await screenshot(debug, 'run-end');
      osScreenshot(shellPid, 'run-end');
    }
  }
  run.integrity.after = snapshotIntegrity();
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  run.errors.push(String(error && error.stack ? error.stack : error));
  exitCode = 1;
} finally {
  try { if (observerTimer !== null) clearInterval(observerTimer); } catch {}
  try { extraWs?.close(); } catch {}
  try { debug?.close(); } catch {}
  try { browser?.close(); } catch {}
  try {
    if (shellPid !== null) {
      killTree(shellPid);
      run.shellExit = await waitGone(shellPid, 10000);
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
    if (samplerPid !== null) {
      killTree(samplerPid);
      run.samplerExit = await waitGone(samplerPid, 5000);
    }
  } catch (error) { run.warnings.push(`sampler cleanup: ${error.message}`); }
  run.finishedAt = nowIso();
  run.samples.lines = countLines(samplesPath);
  run.samples.sha256 = existsSync(samplesPath) ? fileHash(samplesPath) : null;
  run.samples.bytes = existsSync(samplesPath) ? statSync(samplesPath).size : 0;
  run.samples.firstAt = run.samples.lines > 0 ? JSON.parse(readFileSync(samplesPath, 'utf8').split('\n')[0]).at : null;
  run.samples.lastAt = run.samples.lines > 0 ? JSON.parse(readFileSync(samplesPath, 'utf8').trimEnd().split('\n').at(-1)).at : null;
  writeFileSync(join(runDir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  writeFileSync(join(OUT, `${runTag}.latest.json`), `${JSON.stringify({ runTag, runDir, schema: run.schema, label: LABEL, mode: MODE, observer: OBSERVER, startedAt: run.startedAt, finishedAt: run.finishedAt, errors: run.errors }, null, 2)}\n`);
  console.log(JSON.stringify({ runTag, runDir, exitCode, samples: run.samples, phases: run.phases.length, errors: run.errors.length, warnings: run.warnings.length }));
  process.exit(exitCode);
}

function countLines(path) {
  if (!existsSync(path)) return 0;
  const text = readFileSync(path, 'utf8');
  return text === '' ? 0 : text.trimEnd().split('\n').length;
}
