#!/usr/bin/env node
// 架构整改 A/B 复测：单轮执行器（Windows Node，Electron Node 模式 Host + 真实前端 + 模拟串口）。
//
// 基于 dd57482:scripts/runtime-main-baseline/run.mjs，仅做测试夹具适配与观测补充：
// - 快照/版本由参数指定，运行前断言实际加载的 Host/壳/前端资源哈希；
// - 每轮空白临时 home 检查、监听端归属、进程树、运行号与起止时间；
// - 场景输入起止、实际注入数、独立 WS/MCP/归档接收数与内容校验；
// - 停读区间、重连切点、烧录挂起/进度/恢复的真实观测；
// - CDP 与 OS 窗口截图、Host/整树内存与 CPU、持久化水位、正常关闭排空；
// - 失败保留在 round.json.errors，不以 0 填充空样本。
import { fork, spawn, execFileSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync, statSync,
} from 'node:fs';
import { tmpdir, cpus, totalmem, release } from 'node:os';
import { resolve, join, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import net from 'node:net';
import http from 'node:http';
import WebSocket from 'ws';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadConfig, resolveProfile, inputLineNoEol, toolFingerprint } from './common.mjs';

const SCRIPT_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const CONTROLLER_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const require = createRequire(import.meta.url);

function option(name, fallback = null) {
  const argv = process.argv.slice(2);
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
}
const SNAPSHOT = resolve(option('snapshot'));
const LABEL = option('label');
const ROUND = Number(option('round'));
const PAIR = Number(option('pair'));
const POSITION = Number(option('position'));
const ATTEMPT = Number(option('attempt', '1'));
const OUT = resolve(option('out'));
const AGENT_TRANSPORT = option('agent', 'http');
const HOST_ENGINE = option('host-engine', 'electron');
const CONFIG_PATH = resolve(option('config', join(SCRIPT_ROOT, 'runtime-perf.config.json')));
const PROFILE_NAME = option('profile', 'formal');
const { config } = loadConfig(CONFIG_PATH);
const profile = resolveProfile(config, PROFILE_NAME);
const PROJECT = config.project;
const LINE_BYTES = config.input.lineBytes;
const SAMPLING = config.sampling ?? {};
const IDLE_MS = SAMPLING.idleMs ?? 3000;
const MCP_SLEEP_MS = SAMPLING.mcpReadSleepMs ?? 30;
const SETTLE_MS = SAMPLING.postFeedSettleMs ?? 300;
const OBSERVER_RESUME_MS = SAMPLING.observerSlowResumeMs ?? 1300;
const DEFAULT_STOP_READ_MS = 1200;
const ID_PATTERN = new RegExp(`^${String(config.input.linePrefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)`);
const MANIFEST_PATH = resolve(option('manifest'));
assert.ok(['A', 'B'].includes(LABEL));
assert.ok(Number.isInteger(ROUND) && ROUND >= 1 && ROUND <= 6);
assert.equal(AGENT_TRANSPORT, 'http', '本复测正式组固定 HTTP MCP；stdio 不是本轮口径');
assert.ok(['electron', 'node'].includes(HOST_ENGINE));
if (AGENT_TRANSPORT !== config.agentTransport) throw Error(`config agentTransport=${config.agentTransport} 与 --agent ${AGENT_TRANSPORT} 不符`);
if (HOST_ENGINE !== config.hostEngine) throw Error(`config hostEngine=${config.hostEngine} 与 --host-engine ${HOST_ENGINE} 不符`);

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const expected = manifest.groups[LABEL];
assert.ok(expected, `manifest missing label ${LABEL}`);
const otherLabel = LABEL === 'A' ? 'B' : 'A';
const other = manifest.groups[otherLabel];
const marker = JSON.parse(readFileSync(join(SNAPSHOT, '.baseline-source.json'), 'utf8'));
assert.equal(marker.label, LABEL, 'snapshot label mismatch');
assert.equal(marker.commit, expected.commit, 'snapshot commit mismatch');
assert.equal(marker.tree, expected.tree, 'snapshot tree mismatch');
assert.equal(marker.archiveSha256, expected.archiveSha256, 'snapshot archive mismatch');
for (const row of marker.attributionFiles) {
  assert.equal(row.sha256, expected.attributionHashes[row.path], `manifest/marker mismatch: ${row.path}`);
}
const differing = marker.attributionFiles.filter(row => row.sha256 !== other.attributionHashes[row.path]).map(row => row.path);
assert.ok(differing.length > 0, 'A/B attribution hashes are identical; version source cannot be distinguished');

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();
function quantile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}
function summary(values) {
  const finite = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (finite.length === 0) return { n: 0, p50: null, p95: null, min: null, max: null, values: [] };
  return {
    n: finite.length,
    p50: quantile(finite, 0.5),
    p95: quantile(finite, 0.95),
    min: Math.min(...finite),
    max: Math.max(...finite),
    values: finite,
  };
}
function timed(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`${label} timeout`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

mkdirSync(OUT, { recursive: true });
const round = {
  schema: 'skylight-runtime-retest-round/1',
  meta: {
    label: LABEL,
    round: ROUND,
    pair: PAIR,
    position: POSITION,
    attempt: ATTEMPT,
    startedAt: nowIso(),
    agentTransport: AGENT_TRANSPORT,
    hostEngine: HOST_ENGINE,
    project: PROJECT,
    profile: PROFILE_NAME,
    configPath: CONFIG_PATH,
    scenarioCounts: profile.counts,
    totalLines: profile.totalLines,
    extraRecords: profile.extraRecords,
    snapshot: SNAPSHOT,
    snapshotLabel: marker.label,
    commit: marker.commit,
    tree: marker.tree,
    archiveSha256: marker.archiveSha256,
    expected: {
      label: expected.label,
      commit: expected.commit,
      tree: expected.tree,
      archiveSha256: expected.archiveSha256,
      attributionHashes: expected.attributionHashes,
    },
    otherLabel,
    otherCommit: other.commit,
    differingAttributionFiles: differing,
  },
  environment: {},
  config: {},
  versionAttribution: {},
  homeGuard: {},
  samples: [],
  scenarios: [],
  assertions: {},
  integrityFailures: [],
  errors: [],
  warnings: [],
  hostLogTail: '',
};

const environment = {
  capturedAt: nowIso(),
  controller: {
    node: process.version,
    execPath: process.execPath,
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
  },
  os: {
    release: release(),
    version: typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : null,
    cpu: cpus()[0]?.model ?? null,
    logicalCpus: cpus().length,
    memoryBytes: totalmem(),
  },
  electronPackage: JSON.parse(readFileSync(require.resolve('electron/package.json'), 'utf8')).version,
  scripts: ['prepare.mjs', 'fixture.mjs', 'shell-launch.mjs', 'run-round.mjs'].map(name => ({
    name, sha256: sha256(readFileSync(join(SCRIPT_ROOT, name))),
  })),
  gitHead: (() => {
    try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: CONTROLLER_ROOT, encoding: 'utf8' }).trim(); } catch { return null; }
  })(),
};
round.environment = environment;
round.config = {
  path: CONFIG_PATH,
  profile: PROFILE_NAME,
  scenarioCounts: profile.counts,
  totalLines: profile.totalLines,
  extraRecords: profile.extraRecords,
  fingerprint: toolFingerprint(CONFIG_PATH, SCRIPT_ROOT, { electron: environment.electronPackage, node: process.version }),
};

function ps(code) {
  const output = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${code}`,
  ], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }).trim();
  return output === '' ? null : JSON.parse(output);
}
function sample(rootPids, phase) {
  const roots = [...new Set(rootPids.filter(pid => Number.isInteger(pid) && pid > 0))];
  const code = `
$roots=@(${roots.join(',')});
$all=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,CreationDate);
$ids=@($roots);
do { $n=@($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); $ids += $n } while ($n.Count -gt 0);
$rows=@();
foreach($id in ($ids | Sort-Object -Unique)){
  $p=Get-Process -Id $id -ErrorAction SilentlyContinue;
  $c=$all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1;
  $row=@{ Id=[int]$id; ProcessName=($(if($p){$p.ProcessName}else{$c.Name})); ParentProcessId=($(if($c){[int]$c.ParentProcessId}else{$null})); ExecutablePath=($(if($c){$c.ExecutablePath}else{$null})); CommandLine=($(if($c){$c.CommandLine}else{$null})); CreationDate=($(if($c){[string]$c.CreationDate}else{$null})); PrivateMemorySize64=($(if($p){[long]$p.PrivateMemorySize64}else{$null})); CPU=($(if($p -and $null -ne $p.CPU){[double]$p.CPU}else{$null})) };
  $rows += $row;
}
@($rows) | ConvertTo-Json -Compress`;
  try {
    const rows = ps(code);
    const list = Array.isArray(rows) ? rows : (rows === null ? [] : [rows]);
    return { phase, at: Date.now(), atIso: nowIso(), roots, processes: list };
  } catch (error) {
    return { phase, at: Date.now(), atIso: nowIso(), roots, processes: [], error: error.message };
  }
}
function noise() {
  try {
    return ps(`$cpu=(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime; $p=@(Get-Process -Name node,electron,orca,Skylight -ErrorAction SilentlyContinue | Group-Object ProcessName | Select-Object Name,Count); @{totalCpuPercent=$cpu;processCounts=$p;capturedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Depth 4 -Compress`);
  } catch (error) {
    return { error: error.message, capturedAt: nowIso() };
  }
}
function listenerOwnership(ports) {
  const list = ports.filter(port => Number.isInteger(port) && port > 0);
  if (list.length === 0) return [];
  try {
    const rows = ps(`$ports=@(${list.join(',')}); @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ports -contains $_.LocalPort } | Select-Object LocalAddress,LocalPort,OwningProcess) | ConvertTo-Json -Compress`);
    return Array.isArray(rows) ? rows : (rows === null ? [] : [rows]);
  } catch (error) {
    return [{ error: error.message, ports: list }];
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
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}
function snapshotIntegrity() {
  const started = performance.now();
  const changed = marker.files.filter(row => {
    try { return sha256(readFileSync(join(SNAPSHOT, row.path))) !== row.sha256; } catch { return true; }
  }).map(row => row.path);
  const attributed = marker.attributionFiles.filter(row => {
    try { return sha256(readFileSync(join(SNAPSHOT, row.path))) !== row.sha256; } catch { return true; }
  }).map(row => row.path);
  return { checked: marker.files.length, attributedChecked: marker.attributionFiles.length, changed, attributedChanged: attributed, ms: performance.now() - started };
}

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function cdp(port) {
  for (let i = 0; i < 200; i++) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json`).then(response => response.json());
      const page = pages.find(row => row.type === 'page');
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
        let sequence = 0;
        const pending = new Map();
        ws.on('message', buffer => {
          const message = JSON.parse(buffer);
          if (pending.has(message.id)) {
            pending.get(message.id)(message);
            pending.delete(message.id);
          }
        });
        const send = async (method, params = {}) => {
          const id = ++sequence;
          const reply = new Promise(resolve => pending.set(id, resolve));
          ws.send(JSON.stringify({ id, method, params }));
          const message = await timed(reply, 20000, `CDP ${method}`);
          if (message.error) throw Error(`CDP ${method}: ${JSON.stringify(message.error)}`);
          return message.result ?? {};
        };
        try { await send('Page.enable'); } catch {}
        return {
          close: () => ws.close(),
          send,
          evaluate: async expression => {
            const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
            return result.result?.value;
          },
        };
      }
    } catch {}
    await sleep(100);
  }
  throw Error('CDP page timeout');
}
function findResource(frameTree, predicate) {
  const resources = frameTree.resources ?? [];
  for (const resource of resources) {
    if (predicate(resource.url)) return { frameId: frameTree.frame.id, url: resource.url };
  }
  for (const child of frameTree.childFrames ?? []) {
    const found = findResource(child, predicate);
    if (found !== null) return found;
  }
  return null;
}
async function resourceDigest(debug, urlSuffix) {
  try {
    const tree = await debug.send('Page.getResourceTree');
    const found = findResource(tree.frameTree, url => url.endsWith(urlSuffix));
    if (found === null) return { ok: false, reason: 'resource-not-found', urlSuffix };
    const content = await debug.send('Page.getResourceContent', { frameId: found.frameId, url: found.url });
    const bytes = content.base64Encoded ? Buffer.from(content.content, 'base64') : Buffer.from(content.content, 'utf8');
    return { ok: true, url: found.url, bytes: bytes.length, sha256: sha256(bytes) };
  } catch (error) {
    return { ok: false, reason: error.message, urlSuffix };
  }
}
function pngSize(buffer) {
  if (buffer.length < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
function osScreenshot(pid, file) {
  const quoted = file.replaceAll("'", "''");
  const code = `
[Console]::OutputEncoding=[Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Drawing;
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class RTWin32 { [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; } [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect); }';
$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;
if(-not $p){ '{"ok":false,"reason":"process-gone"}'; exit 0 }
$h=$p.MainWindowHandle;
if($h -eq [IntPtr]::Zero){ '{"ok":false,"reason":"no-main-window","title":"' + ($p.MainWindowTitle -replace '"','') + '"}'; exit 0 }
$r=New-Object RTWin32+RECT;
if(-not [RTWin32]::GetWindowRect($h,[ref]$r)){ '{"ok":false,"reason":"get-window-rect-failed"}'; exit 0 }
$w=$r.Right-$r.Left; $hh=$r.Bottom-$r.Top;
if($w -le 0 -or $hh -le 0){ '{"ok":false,"reason":"empty-rect"}'; exit 0 }
$bmp=New-Object System.Drawing.Bitmap $w,$hh;
$g=[System.Drawing.Graphics]::FromImage($bmp);
$g.CopyFromScreen($r.Left,$r.Top,0,0,$bmp.Size);
$bmp.Save('${quoted}',[System.Drawing.Imaging.ImageFormat]::Png);
$g.Dispose(); $bmp.Dispose();
'{"ok":true,"width":' + $w + ',"height":' + $hh + ',"title":"' + ($p.MainWindowTitle -replace '"','') + '"}'
`;
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], { encoding: 'utf8', windowsHide: true }).trim();
    return JSON.parse(output);
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

function httpRequest(path, { method = 'POST', headers = {}, body, agent = null } = {}) {
  const url = new URL(path, discovery.url);
  return new Promise((resolvePromise, reject) => {
    let socket = null;
    const request = http.request(url, { method, headers, agent }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolvePromise({ status: response.statusCode, json, text, localPort: socket?.localPort ?? null });
      });
    });
    request.on('socket', value => { socket = value; });
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}
class McpClient {
  constructor(token) {
    this.token = token;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
    this.sequence = 0;
    this.ports = [];
  }
  async call(name, args) {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: ++this.sequence,
      method: 'tools/call',
      params: { name, arguments: { ...args, project: PROJECT } },
    });
    const started = performance.now();
    const response = await httpRequest('/mcp', {
      headers: { 'content-type': 'application/json', 'x-skylight-token': this.token },
      body,
      agent: this.agent,
    });
    const rtt = performance.now() - started;
    assert.equal(response.status, 200, `MCP HTTP ${response.status}: ${response.text.slice(0, 300)}`);
    assert.ok(response.json?.result, `MCP result missing: ${response.text.slice(0, 300)}`);
    const value = JSON.parse(response.json.result.content[0].text);
    assert.equal(value.ok, true, `MCP tool not ok: ${JSON.stringify(value).slice(0, 300)}`);
    if (Number.isInteger(response.localPort)) this.ports.push(response.localPort);
    return { value, rtt, localPort: response.localPort };
  }
  close() { this.agent.destroy(); }
}

const TOKEN_HEADER = (await import(pathToFileURL(join(SNAPSHOT, 'host/protocol.js')).href)).TOKEN_HEADER;
const SERIAL_LOG_STREAM_PATH = (await import(pathToFileURL(join(SNAPSHOT, 'host/protocol.js')).href)).SERIAL_LOG_STREAM_PATH;

const home = mkdtempSync(join(tmpdir(), 'skylight-retest-round-'));
const homeGuard = {
  homeRedacted: '<round-temp>',
  created: true,
  emptyBeforeStart: readdirSync(home).length === 0,
  entriesBeforeStart: readdirSync(home).length,
};
assert.equal(homeGuard.emptyBeforeStart, true, 'per-round home is not empty');
round.homeGuard = homeGuard;
const env = {
  ...process.env,
  RETEST_SNAPSHOT_ROOT: SNAPSHOT,
  RETEST_CONFIG_PATH: CONFIG_PATH,
  RETEST_PROFILE: PROFILE_NAME,
  RETEST_EXPECT_LABEL: expected.label,
  RETEST_EXPECT_COMMIT: expected.commit,
  RETEST_EXPECT_TREE: expected.tree,
  RETEST_EXPECT_ARCHIVE_SHA256: expected.archiveSha256,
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
delete env.ELECTRON_RUN_AS_NODE;
delete env.SKYLIGHT_SHELL_NO_AUTOSTART;
delete env.DSH_SERIAL_RAW_ENABLED;
delete env.DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION;
delete env.SKYLIGHT_SERIAL_RAW_ENABLED;
delete env.SKYLIGHT_SERIAL_RAW_MAX_BYTES_PER_SESSION;

let shell = null;
let host = null;
let debug = null;
let agent = null;
let discovery = null;
let rootToken = null;
let agentToken = null;
let mcp = null;
let cursor = 1;
let nextId = 0;
const waiters = new Map();
let hostStderr = '';
let shellStderr = '';
let hostExit = null;

function control(command, args = {}) {
  return new Promise((resolvePromise, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(Error(`fixture command timeout: ${command}`));
    }, 60000);
    waiters.set(id, {
      resolve: value => { clearTimeout(timer); resolvePromise(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    host.send({ id, command, ...args });
  });
}
function normalizeLine(text) {
  return String(text).replace(/\r$/, '');
}
function expectedLine(id) {
  return inputLineNoEol(config, id);
}
function lineId(text) {
  const match = ID_PATTERN.exec(text);
  return match === null ? null : Number(match[1]);
}
function latencyFor(ids, times, sentAt, first) {
  const values = [];
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    if (id >= first && id < first + sentAt.length) {
      const sent = sentAt[id - first];
      if (Number.isFinite(times[i]) && Number.isFinite(sent)) values.push(times[i] - sent);
    }
  }
  return values;
}
function countBetween(times, start, end) {
  return times.filter(time => time >= start && time <= end).length;
}
function summarizeIds(ids, first, count) {
  const expected = Array.from({ length: count }, (_, index) => first + index);
  const unique = new Set(ids);
  const filtered = ids.filter(id => id >= first && id < first + count);
  const outOfOrder = filtered.reduce((total, id, index) => total + (index > 0 && id <= filtered[index - 1] ? 1 : 0), 0);
  return {
    n: ids.length,
    filtered: filtered.length,
    unique: unique.size,
    firstId: ids.length === 0 ? null : ids[0],
    lastId: ids.length === 0 ? null : ids[ids.length - 1],
    missing: expected.filter(id => !unique.has(id)).slice(0, 20),
    missingCount: expected.filter(id => !unique.has(id)).length,
    duplicateCount: filtered.length - new Set(filtered).size,
    outOfOrder,
    exact: JSON.stringify(filtered) === JSON.stringify(expected),
  };
}

async function startShell(tag) {
  const debugPort = await freePort();
  const started = performance.now();
  shell = spawn(require('electron'), [
    join(SCRIPT_ROOT, 'shell-launch.mjs'),
    `--user-data-dir=${join(home, 'ud')}`,
    `--remote-debugging-port=${debugPort}`,
  ], { env, cwd: SNAPSHOT, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  shell.stderr.on('data', chunk => { if (shellStderr.length < 200000) shellStderr += chunk.toString('utf8'); });
  const startedDebug = await cdp(debugPort);
  for (let i = 0; i < 200; i++) {
    if (await startedDebug.evaluate(`!!document.querySelector('[data-sh-tree-mount]')`)) {
      const mounted = performance.now() - started;
      // 基线口径的“前端树 DOM 挂载”仍是上面这个条件；资源归属核验要等 body 末尾
      // client.js 真正加载完（readyState=complete 且 script src 列出 client.js）。
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        ready = await startedDebug.evaluate(`document.readyState === 'complete' && Array.from(document.scripts).some(script => script.src.endsWith('/client.js'))`);
        if (ready) break;
        await sleep(100);
      }
      const frontendReadyMs = performance.now() - started;
      const facts = await startedDebug.evaluate(`({
        title: document.title,
        href: location.href,
        readyState: document.readyState,
        visible: document.visibilityState,
        hasFocus: document.hasFocus(),
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
        screenX: window.screenX,
        screenY: window.screenY,
        scripts: Array.from(document.scripts).map(script => script.src),
        treeRows: document.querySelectorAll('[data-sh-tree-row]').length,
        mount: !!document.querySelector('[data-sh-tree-mount]')
      })`);
      return { tag, pid: shell.pid, debugPort, mountedMs: mounted, frontendReadyMs, ready, debug: startedDebug, facts, startedAt: started };
    }
    await sleep(100);
  }
  throw Error(`real frontend tree timeout (${tag})`);
}

const roundStartedAt = Date.now();
try {
  round.noiseBefore = noise();
  round.environment.hostProcessGuard = ps(`@(Get-Process -Name electron,node,Skylight -ErrorAction SilentlyContinue | Group-Object ProcessName | Select-Object Name,Count) | ConvertTo-Json -Compress`);
  round.sourceIntegrityBefore = snapshotIntegrity();
  assert.deepEqual(round.sourceIntegrityBefore.changed, [], 'snapshot changed before round');
  assert.deepEqual(round.sourceIntegrityBefore.attributedChanged, [], 'attribution file changed before round');

  // 1. Host（Electron Node 模式），真实 createMainHost / 服务装配 / HTTP / WS / 管道 / 发现文件。
  const hostBegan = performance.now();
  host = fork(join(SCRIPT_ROOT, 'fixture.mjs'), [], {
    env: HOST_ENGINE === 'electron' ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
    execPath: HOST_ENGINE === 'electron' ? require('electron') : process.execPath,
    execArgv: [],
    cwd: SNAPSHOT,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  host.stderr.on('data', chunk => { if (hostStderr.length < 400000) hostStderr += chunk.toString('utf8'); });
  hostExit = new Promise(resolvePromise => host.once('exit', (code, signal) => resolvePromise({ code, signal, at: Date.now() })));
  discovery = await timed(new Promise((resolvePromise, reject) => {
    host.on('message', message => {
      if (message.ready) resolvePromise(message);
      else if (message.event) round.hostEvents = [...(round.hostEvents ?? []), message];
      else if (waiters.has(message.id)) {
        const waiter = waiters.get(message.id);
        waiters.delete(message.id);
        if (message.error) waiter.reject(Error(message.error));
        else waiter.resolve(message.value);
      }
    });
    host.once('exit', code => reject(Error(`fixture exited ${code}`)));
  }), 30000, 'Host ready');
  round.hostReadyMs = performance.now() - hostBegan;
  rootToken = discovery.token;
  round.host = {
    pid: discovery.pid,
    url: discovery.url,
    port: discovery.port,
    protocol: discovery.protocol,
    versions: discovery.versions,
    execPath: discovery.execPath,
    argv: discovery.argv,
    cwd: discovery.cwd,
    version: discovery.version,
    loadedHashes: discovery.loadedHashes,
    resolvedUrls: discovery.resolvedUrls,
    hostReadyMs: round.hostReadyMs,
  };
  round.versionAttribution.host = {
    markerLabel: discovery.version.markerLabel,
    commit: discovery.version.commit,
    tree: discovery.version.tree,
    archiveSha256: discovery.version.archiveSha256,
    loadedHashes: discovery.loadedHashes,
    resolvedUrls: discovery.resolvedUrls,
  };
  assert.equal(discovery.version.commit, expected.commit);
  assert.equal(discovery.version.tree, expected.tree);
  assert.equal(discovery.version.archiveSha256, expected.archiveSha256);
  for (const row of discovery.loadedHashes) {
    assert.equal(row.sha256, expected.attributionHashes[row.path], `Host loaded hash mismatch: ${row.path}`);
  }
  round.homeGuard.hostDirectory = discovery.home === home;
  round.listenerOwnershipHost = listenerOwnership([discovery.port]);
  const hostListener = (round.listenerOwnershipHost ?? []).find(row => row.LocalPort === discovery.port);
  round.assertions.hostListenerOwnedByHost = hostListener === undefined ? null : hostListener.OwningProcess === discovery.pid;
  if (hostListener !== undefined) assert.equal(hostListener.OwningProcess, discovery.pid, 'Host port owner mismatch');

  // 2. 真实壳 + 真实前端（快照 shell/main.mjs），每轮新 profile。
  const cold = await startShell('cold');
  debug = cold.debug;
  shell = { pid: cold.pid };
  assert.equal(cold.ready, true, 'frontend client.js did not finish loading');
  round.frontendColdMs = cold.mountedMs;
  round.frontendReadyColdMs = cold.frontendReadyMs;
  round.shell = {
    pid: cold.pid,
    execPath: require('electron'),
    debugPort: cold.debugPort,
    cwd: SNAPSHOT,
    argv: [join(SCRIPT_ROOT, 'shell-launch.mjs'), `--user-data-dir=<round-temp>/ud`, `--remote-debugging-port=${cold.debugPort}`],
    frontendMountedMs: cold.mountedMs,
    frontendReadyMs: cold.frontendReadyMs,
    frontendReady: cold.ready,
    facts: cold.facts,
  };
  round.listenerOwnershipShell = listenerOwnership([cold.debugPort]);
  const shellListener = (round.listenerOwnershipShell ?? []).find(row => row.LocalPort === cold.debugPort);
  round.assertions.shellDebugPortOwner = shellListener === undefined ? null : shellListener.OwningProcess;
  round.assertions.shellDebugPortOwnedByShell = shellListener === undefined ? null : shellListener.OwningProcess === cold.pid;

  const observation = JSON.parse(readFileSync(join(home, 'shell-baseline-observation.json'), 'utf8'));
  round.shell.observation = {
    pid: observation.pid,
    versions: observation.versions,
    appData: '<round-temp>/roaming',
    userData: '<round-temp>/ud',
    appPath: observation.appPath,
    execPath: observation.execPath,
    argv: observation.argv,
    cwd: observation.cwd,
    marker: observation.marker,
    loaded: observation.loaded,
  };
  round.versionAttribution.shell = observation.loaded;
  round.assertions.shellUnderTemp = resolve(observation.appData) === resolve(join(home, 'roaming'))
    && resolve(observation.userData) === resolve(join(home, 'ud'));
  assert.equal(round.assertions.shellUnderTemp, true, 'Electron appData/userData not isolated');
  assert.equal(observation.loaded.entrySha256, expected.attributionHashes['shell/main.mjs'], 'shell entry hash mismatch');
  assert.equal(observation.loaded.clientSha256, expected.attributionHashes['client.js'], 'client.js hash mismatch');
  assert.equal(observation.marker.commit, expected.commit);

  const clientResource = await resourceDigest(debug, '/client.js');
  round.versionAttribution.frontendResource = {
    ...clientResource,
    expectedSha256: expected.attributionHashes['client.js'],
    match: clientResource.ok === true && clientResource.sha256 === expected.attributionHashes['client.js'],
    otherSha256: other.attributionHashes['client.js'],
  };
  assert.equal(clientResource.ok, true, 'loaded client.js resource not found');
  assert.equal(clientResource.sha256, expected.attributionHashes['client.js'], 'served client.js hash mismatch');
  const windowResource = await resourceDigest(debug, '/window.html');
  round.versionAttribution.windowResource = {
    ...windowResource,
    match: windowResource.ok === true && windowResource.sha256 === observation.loaded.windowSha256,
  };
  round.versionAttribution.differingFiles = differing.map(path => ({
    path,
    this: expected.attributionHashes[path],
    other: other.attributionHashes[path],
    distinguishable: expected.attributionHashes[path] !== other.attributionHashes[path],
  }));
  round.assertions.versionDistinguishable = differing.length > 0
    && round.versionAttribution.differingFiles.every(row => row.distinguishable);
  assert.equal(round.assertions.versionDistinguishable, true, 'A/B source cannot be distinguished');

  const clockBefore = Date.now();
  const pageNow = await debug.evaluate('Date.now()');
  const clockAfter = Date.now();
  round.clockSkewMs = { pageMinusControllerMs: pageNow - (clockBefore + clockAfter) / 2, before: clockBefore, after: clockAfter, pageNow };
  round.assertions.clockSkewUnder100ms = Math.abs(round.clockSkewMs.pageMinusControllerMs) < 100;

  round.samples.push(sample([cold.pid, discovery.pid], 'idle-start'));
  await sleep(IDLE_MS);
  round.samples.push(sample([cold.pid, discovery.pid], 'idle-end'));

  // 3. 项目令牌与 Agent 注册（真实 /client/register）。
  async function register() {
    const response = await httpRequest('/client/register', {
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: rootToken },
      body: JSON.stringify({ kind: 'mcp', project: PROJECT, pid: process.pid, agent: `retest-${LABEL}-${ROUND}` }),
    });
    assert.equal(response.status, 200, `register HTTP ${response.status}: ${response.text.slice(0, 200)}`);
    assert.ok(response.json?.token, `register token missing: ${response.text.slice(0, 200)}`);
    return response.json.token;
  }
  agentToken = await register();
  const initialMcp = new McpClient(agentToken);
  const opened = await httpRequest('/rpc', {
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: rootToken },
    body: JSON.stringify({
      action: 'serial.open',
      params: { path: 'BENCH-SIMULATED', baudRate: 921600, projectKey: PROJECT, name: 'Retest simulated serial' },
      client: { kind: 'shell' },
    }),
  }).then(response => {
    assert.equal(response.status, 200, `serial.open HTTP ${response.status}`);
    assert.equal(response.json?.ok, true, JSON.stringify(response.json).slice(0, 300));
    return response.json.value;
  });
  const sessionId = opened.session.id;
  round.session = { id: sessionId, path: opened.session.path ?? 'BENCH-SIMULATED', name: opened.session.name ?? null };
  cursor = 1;
  const prime = await initialMcp.call('serial_read', { sessionId, cursor, maxBytes: 1048576 });
  cursor = prime.value.nextCursor ?? cursor;
  mcp = initialMcp;
  round.agent = {
    transport: AGENT_TRANSPORT,
    pid: process.pid,
    registers: 1,
    note: AGENT_TRANSPORT === 'http'
      ? 'HTTP MCP client in the controller; reconnect scenario destroys the TCP agent and re-registers a project token.'
      : 'stdio proxy process; not the baseline formal group.',
  };
  if (AGENT_TRANSPORT === 'stdio') {
    agent = spawn(process.execPath, [join(SNAPSHOT, 'mcp/proxy.mjs'), '--agent-name', `retest-${LABEL}`], {
      env, cwd: SNAPSHOT, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    round.agent.pid = agent.pid;
  }

  await sleep(500);
  round.frontendTreeRowsBeforeClick = await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).map(element => element.textContent)`);
  await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).find(element => element.textContent.includes('Retest simulated serial'))?.click()`);
  await sleep(500);
  round.frontendTreeRowsAfterClick = await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).map(element => element.textContent)`);

  let first = 0;
  const specs = profile.scenarios.map(scenario => ({
    name: scenario.name,
    count: scenario.count,
    delay: scenario.delayMs,
    stopReadMs: scenario.stopReadMs ?? 0,
  }));

  for (const spec of specs) {
    const scenario = {
      name: spec.name,
      count: spec.count,
      delayMs: spec.delay,
      first,
      last: first + spec.count - 1,
      bytes: spec.count * LINE_BYTES,
      receivedIds: [],
      receivedAt: [],
      receivedTexts: [],
      mcpIds: [],
      mcpRttMs: [],
      mcpTexts: [],
      domEvents: [],
      wsContentMismatches: [],
      mcpContentMismatches: [],
      wsFrameCount: 0,
      wsLineEnvelopeCount: 0,
      errors: [],
    };
    let ws = null;
    try {
      if (spec.name === 'agent-reconnect') {
        const oldToken = agentToken;
        const oldPortsAll = [...new Set(mcp.ports)];
        const lastIdBefore = cursor - 1;
        const reconnectAt = Date.now();
        mcp.close();
        agentToken = await register();
        mcp = new McpClient(agentToken);
        round.reconnect = {
          at: reconnectAt,
          atIso: nowIso(),
          cursorBefore: cursor,
          lastIdBefore,
          cursorSemantics: 'cursor 是 1-based 的下一行游标；行号 id = cursor - 1',
          tokenRotated: agentToken !== oldToken,
          oldLocalPortCount: oldPortsAll.length,
          oldLocalPortsSample: oldPortsAll.slice(-20),
          oldClientDestroyed: true,
          newLocalPortCount: null,
          newLocalPortsSample: [],
          firstIdAfter: null,
          firstReadAt: null,
          note: 'HTTP Agent.destroy() then /client/register with a new project token; session and saved cursor kept.',
        };
      }
      if (spec.name === 'flash-recovery') {
        const flashStarted = performance.now();
        const flash = await control('flash');
        round.flash = {
          ...flash,
          simulatedPercents: (flash.outputs ?? [])
            .map(output => /SIMULATED (\d+)%/.exec(output))
            .filter(match => match !== null)
            .map(match => Number(match[1])),
          durationMs: performance.now() - flashStarted,
          stateEvents: (round.hostEvents ?? []).filter(event => event.event === 'flash-state'),
          frontendTextHasSimulated: await debug.evaluate(`document.body.innerText.includes('SIMULATED')`),
          frontendPercentTexts: await debug.evaluate(`Array.from(document.querySelectorAll('*')).filter(element => element.childElementCount === 0 && /SIMULATED\\s+\\d+%/.test(element.textContent)).map(element => element.textContent).slice(0, 20)`),
        };
        assert.equal(flash.ok, true);
        assert.equal(flash.simulated, true);
      }
      scenario.startSample = sample([cold.pid, discovery.pid, agent?.pid], `${spec.name}-start`);
      round.samples.push(scenario.startSample);
      const startPerf = performance.now();
      ws = new WebSocket(
        discovery.url.replace('http', 'ws') + `${SERIAL_LOG_STREAM_PATH}?token=${encodeURIComponent(rootToken)}&sessionId=${sessionId}`,
        { handshakeTimeout: 15000 },
      );
      await new Promise((resolvePromise, reject) => { ws.once('open', resolvePromise); ws.once('error', reject); });
      scenario.wsOpenedAt = Date.now();
      await debug.evaluate(`window.__baselineDom = []; window.__baselineObserver?.disconnect(); window.__baselineSeen = new Set(); window.__baselineObserver = new MutationObserver(() => { for (const element of document.querySelectorAll('*')) { if (element.childElementCount) continue; const match = /^B(\\d+)/.exec(element.textContent); if (match && !window.__baselineSeen.has(+match[1]) && element.getBoundingClientRect().height > 0) { window.__baselineSeen.add(+match[1]); window.__baselineDom.push({ id: +match[1], at: Date.now() }); } } }); window.__baselineObserver.observe(document.body, { childList: true, subtree: true, characterData: true });`);
      ws.on('message', buffer => {
        scenario.wsFrameCount += 1;
        let frame;
        try { frame = JSON.parse(buffer); } catch { return; }
        for (const line of frame.lines ?? []) {
          scenario.wsLineEnvelopeCount += 1;
          const text = normalizeLine(line.text);
          const id = lineId(text);
          if (id === null || id < first || id >= first + spec.count) continue;
          scenario.receivedIds.push(id);
          scenario.receivedAt.push(Date.now());
          scenario.receivedTexts.push(text);
          if (text !== expectedLine(id) && scenario.wsContentMismatches.length < 20) {
            scenario.wsContentMismatches.push({ id, expected: expectedLine(id), actual: text.slice(0, 120) });
          }
        }
      });
      let feeding = true;
      const feedPromise = control('feed', { first, count: spec.count, delay: spec.delay });
      feedPromise.then(value => { feeding = false; return value; }, error => { feeding = false; throw error; });
      let observerPause = null;
      if (spec.name === 'slow-agent') {
        const stopStartedAt = Date.now();
        await sleep(spec.stopReadMs || DEFAULT_STOP_READ_MS);
        const stopEndedAt = Date.now();
        observerPause = {
          kind: 'agent-stop-read',
          startedAt: stopStartedAt,
          endedAt: stopEndedAt,
          requestedMs: spec.stopReadMs || DEFAULT_STOP_READ_MS,
          note: 'Agent MCP read loop intentionally delayed; the real frontend WS consumer stayed active.',
        };
      }
      if (spec.name === 'slow-websocket') {
        const domBefore = await debug.evaluate('window.__baselineDom.length');
        const receivedBefore = scenario.receivedIds.length;
        const pausedAt = Date.now();
        ws._socket.pause();
        setTimeout(() => {
          ws._socket.resume();
          if (observerPause !== null) {
            observerPause.resumedAt = Date.now();
            observerPause.wsReceivedAtResume = scenario.receivedIds.length;
            debug.evaluate('window.__baselineDom.length')
              .then(value => { if (observerPause !== null) observerPause.domSeenAtResume = value; })
              .catch(() => {});
          }
        }, spec.stopReadMs || DEFAULT_STOP_READ_MS);
        const domAtPause = await debug.evaluate('window.__baselineDom.length');
        observerPause = {
          kind: 'observer-socket-stop-read',
          startedAt: pausedAt,
          scheduledResumeAt: pausedAt + (spec.stopReadMs || DEFAULT_STOP_READ_MS),
          requestedMs: spec.stopReadMs || DEFAULT_STOP_READ_MS,
          wsReceivedBefore: receivedBefore,
          domSeenBefore: domBefore,
          domSeenAtPause: domAtPause,
          note: 'Extra observation WS socket paused; the real Electron renderer has its own WS connection and kept consuming. This is not a renderer stall test.',
        };
      }
      const stopRead = observerPause;
      scenario.stopRead = stopRead;
      scenario.mcpCalls = 0;
      scenario.cursorBefore = cursor;
      scenario.mcpPorts = [];
      scenario.mcpDrops = [];
      scenario.firstMcpReadAt = null;
      do {
        const read = await mcp.call('serial_read', { sessionId, cursor, maxBytes: 1048576 });
        scenario.mcpCalls += 1;
        if (scenario.firstMcpReadAt === null) scenario.firstMcpReadAt = Date.now();
        scenario.mcpRttMs.push(read.rtt);
        if (Number.isInteger(read.localPort)) scenario.mcpPorts.push(read.localPort);
        if (Number.isInteger(read.value.dropped)) scenario.mcpDrops.push(read.value.dropped);
        const text = String(read.value.text ?? '');
        scenario.mcpTexts.push(text);
        for (const rawLine of text.split('\n')) {
          const line = normalizeLine(rawLine);
          const id = lineId(line);
          if (id === null || id < first || id >= first + spec.count) continue;
          scenario.mcpIds.push(id);
          if (line !== expectedLine(id) && scenario.mcpContentMismatches.length < 20) {
            scenario.mcpContentMismatches.push({ id, expected: expectedLine(id), actual: line.slice(0, 120) });
          }
        }
        cursor = Number.isInteger(read.value.nextCursor) ? read.value.nextCursor : cursor;
        await sleep(MCP_SLEEP_MS);
      } while (feeding);
      scenario.device = await feedPromise;
      scenario.feedElapsedMs = scenario.device.endedAt - scenario.device.startedAt;
      scenario.feedElapsedPerfMs = performance.now() - startPerf;
      if (spec.name === 'slow-websocket') {
        observerPause.wsReceivedAtResume = Math.max(observerPause.wsReceivedAtResume ?? 0, scenario.receivedIds.length);
      }
      await sleep(SETTLE_MS);
      if (spec.name === 'slow-websocket') await sleep(OBSERVER_RESUME_MS);
      const tail = await mcp.call('serial_read', { sessionId, cursor, maxBytes: 1048576 });
      scenario.mcpCalls += 1;
      scenario.mcpRttMs.push(tail.rtt);
      if (Number.isInteger(tail.localPort)) scenario.mcpPorts.push(tail.localPort);
      if (Number.isInteger(tail.value.dropped)) scenario.mcpDrops.push(tail.value.dropped);
      scenario.mcpTexts.push(String(tail.value.text ?? ''));
      for (const rawLine of String(tail.value.text ?? '').split('\n')) {
        const line = normalizeLine(rawLine);
        const id = lineId(line);
        if (id === null || id < first || id >= first + spec.count) continue;
        scenario.mcpIds.push(id);
        if (line !== expectedLine(id) && scenario.mcpContentMismatches.length < 20) {
          scenario.mcpContentMismatches.push({ id, expected: expectedLine(id), actual: line.slice(0, 120) });
        }
      }
      cursor = Number.isInteger(tail.value.nextCursor) ? tail.value.nextCursor : cursor;
      scenario.cursorAfter = cursor;
      scenario.domEvents = await debug.evaluate('window.__baselineDom');
      await debug.evaluate('window.__baselineObserver?.disconnect()');
      scenario.domLatency = summary(latencyFor(
        scenario.domEvents.map(event => event.id),
        scenario.domEvents.map(event => event.at),
        scenario.device.sentAt,
        first,
      ));
      const lastLineText = expectedLine(first + spec.count - 1);
      scenario.domLastEvidence = await debug.evaluate(`(() => {
        const id = ${first + spec.count - 1};
        const text = ${JSON.stringify(lastLineText)};
        const elements = Array.from(document.querySelectorAll('*')).filter(element => element.childElementCount === 0 && element.textContent.trim() === text);
        return {
          id,
          at: Date.now(),
          found: elements.length > 0,
          count: elements.length,
          rects: elements.slice(0, 3).map(element => { const rect = element.getBoundingClientRect(); return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }; }),
          visibility: document.visibilityState,
          bodyHasLine: document.body.innerText.includes(text),
        };
      })()`);
      scenario.domObservations = await debug.evaluate(`Array.from(document.querySelectorAll('*')).filter(element => element.childElementCount === 0 && /^B\\d+/.test(element.textContent)).map(element => element.textContent).slice(-100)`);
      scenario.domObservationLastId = scenario.domEvents.length === 0 ? null : scenario.domEvents[scenario.domEvents.length - 1].id;
      scenario.domObservationIncludesLast = scenario.domEvents.some(event => event.id === first + spec.count - 1);
      scenario.elapsedMs = performance.now() - startPerf;
      scenario.wsLatency = summary(latencyFor(scenario.receivedIds, scenario.receivedAt, scenario.device.sentAt, first));
      scenario.mcpRtt = summary(scenario.mcpRttMs);
      scenario.mcpRtt.singleSample = scenario.mcpRtt.n === 1;
      scenario.wsIds = summarizeIds(scenario.receivedIds, first, spec.count);
      scenario.mcpIdIntegrity = summarizeIds(scenario.mcpIds, first, spec.count);
      scenario.receivedTextSha256 = sha256(Buffer.from(scenario.receivedTexts.join('\n')));
      scenario.expectedTextSha256 = sha256(Buffer.from(Array.from({ length: spec.count }, (_, index) => expectedLine(first + index)).join('\n')));
      scenario.receivedTextMatches = scenario.wsContentMismatches.length === 0 && scenario.receivedTexts.length === spec.count;
      scenario.mcpTextSha256 = sha256(Buffer.from(scenario.mcpTexts.join('\n')));
      scenario.mcpTextMatches = scenario.mcpContentMismatches.length === 0;
      scenario.receiverThroughputBytesPerSecond = scenario.receivedAt.length === 0
        ? null
        : scenario.bytes / ((Math.max(...scenario.receivedAt) - scenario.device.sentAt[0]) / 1000);
      scenario.inputRateBytesPerSecond = scenario.bytes / (scenario.feedElapsedMs / 1000);
      scenario.deviceDeliveredBytes = scenario.device.deliveredBytes;
      scenario.deviceDeliveredBytesTotal = scenario.device.deliveredBytesTotal;
      scenario.deviceQueuedChunks = scenario.device.queuedChunks;
      scenario.injectedLines = spec.count;
      scenario.injectedBytes = spec.count * LINE_BYTES;
      if (stopRead !== null) {
        stopRead.linesInjectedDuring = countBetween(scenario.device.sentAt, stopRead.startedAt, stopRead.endedAt);
        stopRead.firstMcpReadAt = scenario.firstMcpReadAt;
        stopRead.firstMcpReadAfterStopMs = scenario.firstMcpReadAt === null ? null : scenario.firstMcpReadAt - stopRead.endedAt;
        stopRead.cursorBefore = scenario.cursorBefore;
        stopRead.cursorAfter = scenario.cursorAfter;
      }
      if (observerPause !== null && observerPause.kind === 'observer-socket-stop-read') {
        observerPause.wsReceivedAtResume = Math.max(observerPause.wsReceivedAtResume ?? 0, scenario.receivedIds.length);
        observerPause.domSeenAfter = scenario.domLatency.n;
        observerPause.frontendConsumedWhilePaused = (observerPause.domSeenAtResume ?? 0) > (observerPause.domSeenBefore ?? 0);
        observerPause.wsCaughtUpAfterResume = scenario.receivedIds.length === spec.count;
        observerPause.actualPauseMs = (observerPause.resumedAt ?? Date.now()) - observerPause.startedAt;
      }
      if (spec.name === 'agent-reconnect' && round.reconnect) {
        round.reconnect.firstIdAfter = scenario.mcpIds.length === 0 ? null : scenario.mcpIds[0];
        round.reconnect.firstReadAt = scenario.firstMcpReadAt;
        const newPorts = [...new Set(scenario.mcpPorts)];
        round.reconnect.newLocalPortCount = newPorts.length;
        round.reconnect.newLocalPortsSample = newPorts.slice(-20);
        round.reconnect.newPortsDiffer = newPorts.length > 0;
        round.reconnect.cursorAfter = scenario.cursorAfter;
        round.reconnect.sequenceContinued = scenario.mcpIds.length > 0 && scenario.mcpIds[0] === first;
      }
      scenario.hostStats = await control('stats');
      scenario.endSample = sample([cold.pid, discovery.pid, agent?.pid], spec.name);
      round.samples.push(scenario.endSample);
      scenario.assertions = {
        wsExact: scenario.wsIds.exact,
        mcpExact: scenario.mcpIdIntegrity.exact,
        wsLossZero: scenario.wsIds.missingCount === 0,
        wsDuplicateZero: scenario.wsIds.duplicateCount === 0,
        mcpLossZero: scenario.mcpIdIntegrity.missingCount === 0,
        mcpDuplicateZero: scenario.mcpIdIntegrity.duplicateCount === 0,
        wsOrdered: scenario.wsIds.outOfOrder === 0,
        mcpOrdered: scenario.mcpIdIntegrity.outOfOrder === 0,
        contentMatches: scenario.receivedTextMatches && scenario.mcpTextMatches,
        domSampleNonEmpty: scenario.domLatency.n > 0,
        domLastSeen: scenario.domObservationIncludesLast === true,
        injectionAccounted: scenario.deviceDeliveredBytes + scenario.deviceQueuedChunks * LINE_BYTES === scenario.bytes,
        deviceQueueDrainedAtEnd: scenario.hostStats?.device?.queuedChunks === 0,
      };
      const failed = Object.entries(scenario.assertions).filter(([, value]) => value !== true);
      if (failed.length > 0) {
        round.integrityFailures.push({ scenario: spec.name, failed: failed.map(([key]) => key) });
      }
      ws?.close();
    } catch (error) {
      scenario.errors.push(error.stack ?? String(error));
      round.errors.push(`${spec.name}: ${error.message}`);
      try { ws?.close(); } catch {}
    }
    delete scenario.startSample;
    delete scenario.endSample;
    round.scenarios.push(scenario);
    first += spec.count;
  }

  // 4. 归档读回与内容校验。
  try {
    const archived = await control('archive');
    const bytes = Buffer.from(archived.bytes, 'base64');
    const text = bytes.toString('utf8');
    // 归档是 ndjson：每行 {t,s,x}，x 是带尾随换行的原始文本。按记录解析后再校验
    // 8300 个 B 行的内容；不能把 JSON 外壳当成行内容。
    const rawLines = text.split(/\r?\n/).filter(line => line !== '');
    const records = [];
    const badRecords = [];
    for (const line of rawLines) {
      try { records.push(JSON.parse(line)); } catch { badRecords.push(line.slice(0, 120)); }
    }
    const recordTexts = records.map(record => String(record.x ?? ''));
    const recordKinds = records.reduce((counts, record) => {
      const key = String(record.s ?? 'unknown');
      counts[key] = (counts[key] ?? 0) + 1;
      return counts;
    }, {});
    const allIds = [...text.matchAll(/B(\d{8})/g)].map(match => Number(match[1]));
    const bLines = recordTexts
      .flatMap(value => value.split(/\r?\n/))
      .map(line => line.replace(/\r+$/, ''))
      .filter(line => /^B\d{8} x{68}$/.test(line));
    const bLineIds = bLines.map(line => Number(line.slice(1, 9)));
    const bLineIdSet = new Set(bLineIds);
    const expectedIds = Array.from({ length: first }, (_, index) => index);
    const bLineMissing = expectedIds.filter(id => !bLineIdSet.has(id));
    const bLineMismatched = bLines.filter(line => line !== expectedLine(Number(line.slice(1, 9))));
    const simulated = recordTexts.flatMap(value => [...value.matchAll(/SIMULATED (\d+)%/g)].map(match => Number(match[1])));
    const contentMismatches = bLineMismatched.slice(0, 20);
    round.archive = {
      bytes: bytes.length,
      sha256: archived.sha256,
      badLines: archived.badLines,
      badRecords: badRecords.length,
      badRecordSample: badRecords.slice(0, 3),
      eof: archived.eof,
      benchmarkLines: allIds.length,
      bLineCount: bLines.length,
      bLineIds,
      bLineMissingCount: bLineMissing.length,
      bLineMissingSample: bLineMissing.slice(0, 20),
      bLineMismatchCount: bLineMismatched.length,
      simulatedProgressLines: simulated.length,
      simulatedPercents: simulated,
      recordCount: records.length,
      recordKinds,
      firstRecord: records[0] ?? null,
      idsExact: JSON.stringify(allIds) === JSON.stringify(expectedIds),
      contentExact: bLines.length === first && bLineMissing.length === 0 && bLineMismatched.length === 0,
      contentMismatches,
      firstId: allIds[0] ?? null,
      lastId: allIds[allIds.length - 1] ?? null,
      note: 'Readable ndjson file bytes; not fsync completion.',
    };
    round.assertions.archiveIdsExact = round.archive.idsExact;
    round.assertions.archiveContentExact = round.archive.contentExact;
    round.assertions.archiveBytesExact = bytes.length >= first * LINE_BYTES;
    const archiveFailed = [];
    if (round.assertions.archiveIdsExact !== true) archiveFailed.push('archiveIdsExact');
    if (round.assertions.archiveContentExact !== true) archiveFailed.push('archiveContentExact');
    if (round.assertions.archiveBytesExact !== true) archiveFailed.push('archiveBytesExact');
    if (archiveFailed.length > 0) {
      round.integrityFailures.push({ scenario: 'archive', failed: archiveFailed });
    }
  } catch (error) {
    round.errors.push(`archive: ${error.message}`);
  }

  // 5. 同 Host、复用 profile 的窗口复开。
  try {
    debug.close();
    killTree(cold.pid);
    round.shellColdExit = await waitGone(cold.pid, 10000);
    const warm = await startShell('warm');
    debug = warm.debug;
    shell = { pid: warm.pid };
    round.shellWarm = {
      pid: warm.pid,
      debugPort: warm.debugPort,
      frontendMountedMs: warm.mountedMs,
      frontendReadyMs: warm.frontendReadyMs,
      frontendReady: warm.ready,
      facts: warm.facts,
    };
    round.frontendWarmMs = warm.mountedMs;
    round.frontendReadyWarmMs = warm.frontendReadyMs;
    assert.equal(warm.ready, true, 'warm frontend client.js did not finish loading');
    const warmClient = await resourceDigest(debug, '/client.js');
    round.versionAttribution.frontendResourceWarm = {
      ...warmClient,
      expectedSha256: expected.attributionHashes['client.js'],
      match: warmClient.ok === true && warmClient.sha256 === expected.attributionHashes['client.js'],
    };
    assert.equal(round.versionAttribution.frontendResourceWarm.match, true, 'warm served client.js hash mismatch');
    round.samples.push(sample([warm.pid, discovery.pid], 'warm-frontend'));

    // 截图在全部计时结束后采集；覆盖层仅为运行号可核对，不参与任何测点。
    const badgeText = `RETEST ${LABEL} ${expected.commit.slice(0, 12)} round ${ROUND} pair ${PAIR} session ${sessionId}`;
    await debug.evaluate(`(() => { const badge = document.createElement('div'); badge.id = 'retest-badge'; badge.textContent = ${JSON.stringify(badgeText)}; badge.style.cssText = 'position:fixed;left:12px;top:10px;z-index:2147483647;background:#000;color:#0f0;font:600 16px/1.4 monospace;padding:8px 10px;border:2px solid #0f0;border-radius:4px;pointer-events:none;'; document.body.appendChild(badge); })()`);
    const shot = await debug.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const shotBuffer = Buffer.from(shot.data, 'base64');
    const shotPath = join(OUT, `screenshot-${LABEL}-round-${ROUND}-cdp.png`);
    writeFileSync(shotPath, shotBuffer);
    round.screenshot = {
      kind: 'cdp-page-capture',
      path: basename(shotPath),
      bytes: shotBuffer.length,
      sha256: sha256(shotBuffer),
      png: pngSize(shotBuffer),
      badgeText,
      capturedAt: nowIso(),
      note: 'Captured after all timed phases; badge is test instrumentation only.',
    };
    const osPath = join(OUT, `screenshot-${LABEL}-round-${ROUND}-os.png`);
    const osShot = osScreenshot(warm.pid, osPath);
    round.screenshotOs = { ...osShot, path: basename(osPath), capturedAt: nowIso() };
    await debug.evaluate(`document.getElementById('retest-badge')?.remove()`);
  } catch (error) {
    round.errors.push(`warm/restart/screenshot: ${error.message}`);
  }

  // 6. 正常关闭：先取尽 Host 侧统计，再 dispose，记录排空（可观察部分）。
  try {
    mcp?.close();
    if (agent !== null) {
      killTree(agent.pid);
      round.agent.processExit = await waitGone(agent.pid, 5000);
    }
    debug?.close();
    if (shell !== null) {
      killTree(shell.pid);
      round.shellExit = await waitGone(shell.pid, 10000);
    }
    const stopPromise = control('stop');
    const stopValue = await stopPromise;
    const exit = await timed(hostExit, 20000, 'host exit');
    round.shutdown = { stats: stopValue, hostExit: exit, hostGone: await waitGone(discovery.pid, 5000) };
  } catch (error) {
    round.errors.push(`shutdown: ${error.message}`);
  }
} catch (error) {
  round.errors.push(error.stack ?? String(error));
} finally {
  try { mcp?.close(); } catch {}
  try { debug?.close(); } catch {}
  for (const pid of [shell?.pid, host?.pid, agent?.pid]) {
    if (Number.isInteger(pid)) { try { execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }
  }
  round.noiseAfter = noise();
  try {
    round.sourceIntegrityAfter = snapshotIntegrity();
    round.assertions.sourceUnchanged = round.sourceIntegrityAfter.changed.length === 0
      && round.sourceIntegrityAfter.attributedChanged.length === 0;
  } catch (error) {
    round.errors.push(`sourceIntegrityAfter: ${error.message}`);
  }
  round.meta.finishedAt = nowIso();
  round.meta.wallMs = Date.now() - roundStartedAt;
  round.hostLogTail = hostStderr.slice(-20000);
  round.shellLogTail = shellStderr.slice(-10000);
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    round.homeGuard.removed = true;
  } catch (error) {
    round.homeGuard.removed = false;
    round.homeGuard.removeError = error.message;
  }
  round.meta.valid = round.errors.length === 0
    && round.integrityFailures.length === 0
    && round.assertions.sourceUnchanged === true
    && round.assertions.versionDistinguishable === true
    && round.homeGuard.removed === true;

  // 脱敏：不落临时 home、令牌或用户名。
  const secrets = [home, rootToken, agentToken].filter(secret => typeof secret === 'string' && secret.length >= 8);
  let serialized = JSON.stringify(round, null, 2);
  for (const secret of secrets) serialized = serialized.split(secret).join('<redacted>');
  serialized = serialized.split('C:\\\\Users\\\\Administrator').join('<user>');
  serialized = serialized.split('C:\\Users\\Administrator').join('<user>');
  serialized = serialized.split('C:/Users/Administrator').join('<user>');
  writeFileSync(join(OUT, 'round.json'), serialized);
  if (hostStderr !== '') {
    let log = hostStderr.split(home).join('<round-temp>').split('C:\\Users\\Administrator').join('<user>');
    for (const secret of secrets) log = log.split(secret).join('<redacted>');
    writeFileSync(join(OUT, 'host-stderr.log'), log.slice(-200000));
  }
  console.log(JSON.stringify({
    round: ROUND,
    label: LABEL,
    attempt: ATTEMPT,
    valid: round.meta.valid,
    errors: round.errors,
    integrityFailures: round.integrityFailures,
    hostReadyMs: round.hostReadyMs,
    coldMs: round.shell?.frontendMountedMs,
    warmMs: round.frontendWarmMs,
    scenarios: round.scenarios.map(scenario => ({
      name: scenario.name,
      ws: scenario.wsIds?.exact,
      mcp: scenario.mcpIdIntegrity?.exact,
      domN: scenario.domLatency?.n,
    })),
  }));
  process.exit(round.meta.valid ? 0 : 1);
}
