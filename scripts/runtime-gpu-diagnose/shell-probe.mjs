// 诊断用壳加载器：只做路径隔离、版本断言、诊断开关、主进程事实端点。
// 真实入口仍是快照里的 shell/main.mjs；不复制、不改写产品启动逻辑。
import { app, BrowserWindow, screen } from 'electron';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { sha256, readMarker, assertSnapshot, recordWindowEvents, startFactsServer } from './probe-common.mjs';

const source = resolve(process.env.RETEST_SNAPSHOT_ROOT ?? process.env.BASELINE_SOURCE_ROOT);
const marker = readMarker(source);
assertSnapshot(source, marker, process.env);
assert.equal(marker.schema, 'skylight-runtime-retest/1');

const entryPath = join(source, 'shell/main.mjs');
const entrySha256 = sha256(readFileSync(entryPath));
const clientSha256 = sha256(readFileSync(join(source, 'client.js')));
const windowSha256 = sha256(readFileSync(join(source, 'shell/window.html')));
const markerEntry = marker.attributionFiles.find(row => row.path === 'shell/main.mjs');
const markerClient = marker.attributionFiles.find(row => row.path === 'client.js');
assert.equal(entrySha256, markerEntry?.sha256, 'shell entry hash mismatch');
assert.equal(clientSha256, markerClient?.sha256, 'client.js hash mismatch');

const home = resolve(process.env.SKYLIGHT_HOME);
assert.ok(home.length > 0, 'SKYLIGHT_HOME required');
assert.ok(/skylight.*gpu-diag/.test(home), `SKYLIGHT_HOME must be a gpu-diagnose temp dir: ${home}`);
const appData = join(home, 'roaming');
const userData = join(home, 'ud');
mkdirSync(appData, { recursive: true });
mkdirSync(userData, { recursive: true });
app.setPath('appData', appData);
app.setPath('userData', userData);

// 诊断开关只用于解释来源（例如 --disable-gpu-compositing），不进入产品代码。
const switches = JSON.parse(process.env.GPU_DIAG_SWITCHES ?? '[]');
for (const item of switches) {
  if (typeof item?.name !== 'string' || item.name === '') continue;
  if (typeof item.value === 'string' && item.value !== '') app.commandLine.appendSwitch(item.name, item.value);
  else app.commandLine.appendSwitch(item.name);
}

const windows = [];
const events = [];
recordWindowEvents(windows, events, app);

// 可选地强制内容像素尺寸；默认不干预产品窗口。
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
    extra: { switches, forceContent },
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
    loaded: { entryUrl, entryPath, entrySha256, clientSha256, windowSha256 },
    factsPort: facts.port,
    switches,
    writeAt: new Date().toISOString(),
  }));
  writeFileSync(join(home, 'facts-port.txt'), String(facts.port));
});
await import(entryUrl);
