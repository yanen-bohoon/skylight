// 日志视口验证的壳加载器：产品入口仍是快照里的 shell/main.mjs。
//
// 与 runtime-gpu-card-validate/shell-probe.mjs 同构，只保留本任务需要的部分：
// 1. 隔离 appData/userData 到本轮临时 home；
// 2. 归属校验：变体快照只允许 variant.json 声明的 client.js 哈希，其余文件仍逐字节
//    对齐 f1630e0 快照；
// 3. 主进程事实端点（窗口/显示器/GPU feature status/app metrics），不注入产品 DOM。
import { app, BrowserWindow, screen } from 'electron';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { sha256, readMarker, assertSnapshot, recordWindowEvents, startFactsServer } from '../runtime-gpu-diagnose/probe-common.mjs';

const source = resolve(process.env.RETEST_SNAPSHOT_ROOT ?? process.env.BASELINE_SOURCE_ROOT);
const marker = readMarker(source);
assertSnapshot(source, marker, process.env);
assert.equal(marker.schema, 'skylight-runtime-retest/1');

const variantPath = join(source, 'variant.json');
const variant = existsSync(variantPath) ? JSON.parse(readFileSync(variantPath, 'utf8')) : null;
const modifiedPaths = Array.isArray(variant?.modifiedPaths) ? variant.modifiedPaths : [];
if (variant !== null) {
  assert.equal(variant.sourceCommit, marker.commit, 'variant sourceCommit mismatch');
  assert.equal(variant.sourceTree, marker.tree, 'variant sourceTree mismatch');
  assert.equal(variant.sourceArchiveSha256, marker.archiveSha256, 'variant sourceArchiveSha256 mismatch');
}
const expectedHashes = {};
for (const row of marker.attributionFiles) {
  if (modifiedPaths.includes(row.path)) {
    const file = variant?.files?.[row.path];
    assert.ok(file !== null && typeof file === 'object' && typeof file.afterSha256 === 'string',
      `variant 缺少修改文件哈希: ${row.path}`);
    expectedHashes[row.path] = file.afterSha256;
  } else {
    expectedHashes[row.path] = row.sha256;
  }
}
const loadedHashes = {};
for (const row of marker.attributionFiles) {
  const actual = sha256(readFileSync(join(source, row.path)));
  assert.equal(actual, expectedHashes[row.path], `source file hash mismatch: ${row.path}`);
  loadedHashes[row.path] = actual;
}
const entryPath = join(source, 'shell/main.mjs');
const entrySha256 = loadedHashes['shell/main.mjs'];
const clientSha256 = loadedHashes['client.js'];
const windowSha256 = sha256(readFileSync(join(source, 'shell/window.html')));

const home = resolve(process.env.SKYLIGHT_HOME);
assert.ok(home.length > 0, 'SKYLIGHT_HOME required');
assert.ok(/skylight-log-viewport-round-/.test(home), `SKYLIGHT_HOME must be a log-viewport temp dir: ${home}`);
const appData = join(home, 'roaming');
const userData = join(home, 'ud');
mkdirSync(appData, { recursive: true });
mkdirSync(userData, { recursive: true });
app.setPath('appData', appData);
app.setPath('userData', userData);

// 诊断开关只用于机制解释，本任务默认空数组；不为任何候选强关 GPU 加速。
const switches = JSON.parse(process.env.GPU_DIAG_SWITCHES ?? '[]');
for (const item of switches) {
  if (typeof item?.name !== 'string' || item.name === '') continue;
  if (typeof item.value === 'string' && item.value !== '') app.commandLine.appendSwitch(item.name, item.value);
  else app.commandLine.appendSwitch(item.name);
}

const windows = [];
const events = [];
recordWindowEvents(windows, events, app);

const forceContent = /^\d+x\d+$/.test(process.env.GPU_DIAG_SET_CONTENT ?? '') ? process.env.GPU_DIAG_SET_CONTENT.split('x').map(Number) : null;
if (process.env.GPU_DIAG_FOCUS !== '0') {
  app.on('browser-window-created', (_event, win) => {
    win.once('show', () => setTimeout(() => { try { win.focus(); } catch {} }, 80));
  });
}
if (forceContent !== null) {
  app.on('browser-window-created', (_event, win) => {
    win.once('ready-to-show', () => {
      try { win.setContentSize(forceContent[0], forceContent[1]); } catch {}
    });
  });
}

let facts = null;
const entryUrl = pathToFileURL(entryPath).href;
app.whenReady().then(async () => {
  facts = await startFactsServer({
    app, screen, windows, events, source,
    entry: { entryUrl, entryPath, entrySha256, clientSha256, windowSha256 },
    extra: { switches, forceContent, variant },
  });
  writeFileSync(join(home, 'shell-baseline-observation.json'), JSON.stringify({
    pid: process.pid,
    versions: process.versions,
    appData: app.getPath('appData'),
    userData: app.getPath('userData'),
    appPath: app.getAppPath(),
    execPath: process.execPath,
    argv: process.argv,
    cwd: process.cwd(),
    source,
    marker: { label: marker.label, commit: marker.commit, tree: marker.tree, archiveSha256: marker.archiveSha256 },
    variant: variant === null ? null : {
      label: variant.label,
      kind: variant.kind ?? null,
      modifiedPaths,
      files: variant.files ?? null,
    },
    loaded: { entryUrl, entryPath, entrySha256, clientSha256, windowSha256, hashes: loadedHashes },
    factsPort: facts.port,
    switches,
    writeAt: new Date().toISOString(),
  }));
  writeFileSync(join(home, 'facts-port.txt'), String(facts.port));
});
await import(entryUrl);
