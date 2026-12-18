// 设备卡首绘验证的壳加载器：与 runtime-gpu-diagnose/shell-probe.mjs 同构，产品入口仍是
// 快照里的 shell/main.mjs。相对原探针只多两件事：
// 1. 支持隔离快照副本上的候选补丁（variant.json 声明 modifiedPaths 与 afterSha256），
//    其余归属文件仍必须与快照标记逐字节一致；
// 2. 可选地把一份“首绘观测脚本”通过 Electron 主进程 debugger 在文档创建前注入（只观测，
//    不改产品代码）；注入在 did-finish-load 后立即断开，避免占用外部 CDP 会话。
import { app, BrowserWindow, screen, session, ipcMain } from 'electron';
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
assert.ok(/skylight-retest-round-gpu-card-validate-/.test(home), `SKYLIGHT_HOME must be a gpu-card-validate temp dir: ${home}`);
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

const windows = [];
const events = [];
recordWindowEvents(windows, events, app);

const forceContent = /^\d+x\d+$/.test(process.env.GPU_DIAG_SET_CONTENT ?? '') ? process.env.GPU_DIAG_SET_CONTENT.split('x').map(Number) : null;
if (process.env.GPU_DIAG_FOCUS !== '0') {
  app.on('browser-window-created', (_event, win) => {
    win.once('show', () => setTimeout(() => { try { win.focus(); } catch {} }, 80));
  });
}
// 首绘取证截图：窗口 ready-to-show / show 后抓当前 webContents；都在首绘之后，不进入首绘计时。
const captureDir = process.env.GPU_CARD_CAPTURE_DIR ?? '';
const captures = [];
if (captureDir !== '') {
  app.on('browser-window-created', (_event, win) => {
    const save = async name => {
      try {
        mkdirSync(captureDir, { recursive: true });
        const image = await win.webContents.capturePage();
        const buffer = image.toPNG();
        const file = join(captureDir, `${name}.png`);
        writeFileSync(file, buffer);
        captures.push({ name, at: Date.now(), bytes: buffer.length, sha256: sha256(buffer), size: image.getSize() });
      } catch (error) {
        captures.push({ name, at: Date.now(), error: String(error?.message ?? error) });
      }
    };
    win.once('ready-to-show', () => { void save('ready-to-show'); });
    win.once('show', () => { void save('show'); });
  });
  // 仅取证用的状态截图：状态变化时立刻抓当前 webContents；会额外触发帧，只在不参与计时的补充轮启用。
  if (process.env.GPU_CARD_CAPTURE_STATES === '1') {
    ipcMain.on('card-validate:state', (_event, payload) => {
      const win = windows.at(-1);
      if (win === undefined || win === null || win.isDestroyed()) return;
      const status = payload?.snapshot?.status ?? payload?.snapshot?.empty ?? 'none';
      const index = captures.filter(row => row.kind === 'state').length + 1;
      if (index > 20) return;
      const name = `state-${String(index).padStart(2, '0')}-${String(status).replace(/[^A-Za-z0-9_-]/g, '_')}`;
      const requestedAt = Date.now();
      void win.webContents.capturePage().then(image => {
        const buffer = image.toPNG();
        const file = join(captureDir, `${name}.png`);
        mkdirSync(captureDir, { recursive: true });
        writeFileSync(file, buffer);
        captures.push({ kind: 'state', name, requestedAt, capturedAt: Date.now(), pageT: payload?.t ?? null, pageWall: payload?.wall ?? null, status, signature: payload?.signature ?? null, bytes: buffer.length, sha256: sha256(buffer), size: image.getSize() });
      }).catch(error => captures.push({ kind: 'state', name, requestedAt, pageT: payload?.t ?? null, status, error: String(error?.message ?? error) }));
    });
  }
}
if (forceContent !== null) {
  app.on('browser-window-created', (_event, win) => {
    win.once('ready-to-show', () => {
      try { win.setContentSize(forceContent[0], forceContent[1]); } catch {}
    });
  });
}

// 首绘观测 preload：session.setPreloads 在产品 preload 之外追加，文档创建前运行（隔离世界）。
const earlyPreloadPath = process.env.GPU_CARD_EARLY_PRELOAD ?? '';
let earlyPreload = null;
if (earlyPreloadPath !== '' && existsSync(earlyPreloadPath)) {
  earlyPreload = { path: earlyPreloadPath, registered: false, preloadsBefore: null, preloadsAfter: null, errors: [] };
  // 在 shell/main.mjs 的 app.whenReady 续体之前注册（本文件的 then 先入队）。
  app.whenReady().then(() => {
    try {
      const ses = session.defaultSession;
      earlyPreload.preloadsBefore = typeof ses.getPreloadScripts === 'function' ? ses.getPreloadScripts() : null;
      if (typeof ses.registerPreloadScript === 'function') {
        earlyPreload.id = ses.registerPreloadScript({ type: 'frame', filePath: earlyPreloadPath });
      } else {
        const existing = typeof ses.getPreloads === 'function' ? ses.getPreloads() : [];
        ses.setPreloads([...existing, earlyPreloadPath]);
      }
      earlyPreload.preloadsAfter = typeof ses.getPreloadScripts === 'function' ? ses.getPreloadScripts() : null;
      earlyPreload.registered = true;
    } catch (error) {
      earlyPreload.errors.push(`registerPreloadScript: ${error?.message ?? error}`);
    }
  });
}

// 首绘观测脚本（debugger 注入版，保留作对照；首载导航通常早于 addScript 注册，优先用 preload）。
const earlyScriptPath = process.env.GPU_CARD_EARLY_SCRIPT ?? '';
let earlyInjection = null;
if (earlyScriptPath !== '' && existsSync(earlyScriptPath)) {
  const earlySource = readFileSync(earlyScriptPath, 'utf8');
  earlyInjection = { path: earlyScriptPath, bytes: Buffer.byteLength(earlySource), attached: false, registeredAt: null, errors: [], events: [], hook: null };
  const injectEarly = (hook, contents) => {
    if (earlyInjection.attached === true) return;
    try {
      const dbg = contents.debugger;
      dbg.attach('1.3');
      earlyInjection.attached = true;
      earlyInjection.hook = hook;
      dbg.on('message', (_event, method, params) => {
        if (earlyInjection.events.length < 50) earlyInjection.events.push({ at: Date.now(), method, params: method.startsWith('Page.screencastFrame') ? { sessionId: params?.sessionId } : params });
      });
      dbg.on('detach', (_event, reason) => earlyInjection.events.push({ at: Date.now(), method: 'detach', reason }));
      // 先注册再 enable：addScript 必须在 loadFile 之前进入队列。
      dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: earlySource })
        .then(result => { earlyInjection.registeredAt = Date.now(); earlyInjection.scriptIdentifier = result?.identifier ?? null; })
        .catch(error => earlyInjection.errors.push(`addScript: ${error?.message ?? error}`));
      dbg.sendCommand('Page.enable').catch(error => earlyInjection.errors.push(`Page.enable: ${error?.message ?? error}`));
      contents.once('did-finish-load', () => {
        setTimeout(() => { try { dbg.detach(); } catch {} }, 50);
      });
    } catch (error) {
      earlyInjection.errors.push(`${hook}: ${error?.message ?? error}`);
    }
  };
  app.on('web-contents-created', (_event, contents) => {
    try { writeFileSync(join(home, 'early-hook.log'), `web-contents-created ${Date.now()}\n`, { flag: 'a' }); } catch {}
    injectEarly('web-contents-created', contents);
  });
  app.on('browser-window-created', (_event, win) => {
    try { writeFileSync(join(home, 'early-hook.log'), `browser-window-created ${Date.now()}\n`, { flag: 'a' }); } catch {}
    injectEarly('browser-window-created', win.webContents);
  });
  try { writeFileSync(join(home, 'early-hook.log'), `hooks registered ${Date.now()} webContents=${app.listenerCount('web-contents-created')} windows=${app.listenerCount('browser-window-created')}\n`, { flag: 'a' }); } catch {}
}

let facts = null;
const entryUrl = pathToFileURL(entryPath).href;
app.whenReady().then(async () => {
  facts = await startFactsServer({
    app, screen, windows, events, source,
    entry: { entryUrl, entryPath, entrySha256, clientSha256, windowSha256 },
    extra: { switches, forceContent, variant, earlyInjection, earlyPreload, captures },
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
    earlyInjection,
    earlyPreload,
    captures,
    writeAt: new Date().toISOString(),
  }));
  writeFileSync(join(home, 'facts-port.txt'), String(facts.port));
});
await import(entryUrl);
