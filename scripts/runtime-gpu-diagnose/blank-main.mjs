// 空白 Electron 窗口基线：窗口尺寸/DPI/图形后端与产品壳一致，但没有 Skylight UI。
// 只用于解释 GPU 进程的固定基线，不是产品入口。
import { app, BrowserWindow, screen } from 'electron';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { recordWindowEvents, startFactsServer } from './probe-common.mjs';

const home = resolve(process.env.SKYLIGHT_HOME);
assert.ok(/skylight.*gpu-diag/.test(home), `SKYLIGHT_HOME must be a gpu-diagnose temp dir: ${home}`);
const appData = join(home, 'roaming');
const userData = join(home, 'ud');
mkdirSync(appData, { recursive: true });
mkdirSync(userData, { recursive: true });
app.setPath('appData', appData);
app.setPath('userData', userData);

const switches = JSON.parse(process.env.GPU_DIAG_SWITCHES ?? '[]');
for (const item of switches) {
  if (typeof item?.name !== 'string' || item.name === '') continue;
  if (typeof item.value === 'string' && item.value !== '') app.commandLine.appendSwitch(item.name, item.value);
  else app.commandLine.appendSwitch(item.name);
}

const options = JSON.parse(process.env.GPU_DIAG_BLANK ?? JSON.stringify({
  width: 1280,
  height: 820,
  backgroundColor: '#101418',
  titleBarOverlay: { color: '#141a20', symbolColor: '#c9d1d9', height: 47 },
}));
const windows = [];
const events = [];
recordWindowEvents(windows, events, app);
app.on('browser-window-created', (_event, win) => {
  win.once('show', () => setTimeout(() => { try { win.focus(); } catch {} }, 80));
});

const bodyHtml = process.env.GPU_DIAG_BLANK_BODY_FILE ? readFileSync(process.env.GPU_DIAG_BLANK_BODY_FILE, 'utf8') : '';
const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;background:${options.backgroundColor ?? '#101418'};overflow:hidden}</style></head><body>${bodyHtml}</body></html>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: options.width ?? 1280,
    height: options.height ?? 820,
    show: false,
    title: 'GPU diag blank',
    backgroundColor: options.backgroundColor ?? '#101418',
    ...(process.platform === 'win32'
      ? { titleBarStyle: 'hidden', titleBarOverlay: options.titleBarOverlay ?? { color: '#141a20', symbolColor: '#c9d1d9', height: 47 } }
      : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.once('ready-to-show', () => win.show());
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  // data: 页面 ready-to-show 可能早于原生窗口可显示；延迟再 show 一次并记录结果。
  setTimeout(() => {
    try { win.show(); win.focus(); } catch {}
  }, 300);
  const facts = await startFactsServer({
    app, screen, windows, events, source: 'blank-window', entry: { entryUrl: null },
    extra: { switches, blank: options },
  });
  writeFileSync(join(home, 'blank-observation.json'), JSON.stringify({
    pid: process.pid,
    versions: process.versions,
    appData: app.getPath('appData'),
    userData: app.getPath('userData'),
    execPath: process.execPath,
    argv: process.argv,
    factsPort: facts.port,
    options,
    switches,
    writeAt: new Date().toISOString(),
  }));
  writeFileSync(join(home, 'facts-port.txt'), String(facts.port));
});
