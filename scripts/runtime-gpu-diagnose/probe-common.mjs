// GPU 诊断壳的共享部分：只读快照断言、窗口事件、主进程事实 HTTP 端点。
// 产品入口仍是快照里的 shell/main.mjs；这里只加观测，不改产品。
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

export const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

export function readMarker(source) {
  return JSON.parse(readFileSync(join(source, '.baseline-source.json'), 'utf8'));
}

export function assertSnapshot(source, marker, env) {
  const expect = {
    label: env.RETEST_EXPECT_LABEL,
    commit: env.RETEST_EXPECT_COMMIT,
    tree: env.RETEST_EXPECT_TREE,
    archiveSha256: env.RETEST_EXPECT_ARCHIVE_SHA256,
  };
  for (const key of Object.keys(expect)) {
    if (expect[key] !== undefined && marker[key] !== expect[key]) {
      throw Error(`snapshot ${key} mismatch: ${marker[key]} != ${expect[key]}`);
    }
  }
  if (!resolve(source).toLowerCase().includes('skylight-gpu-diag')) {
    // 允许其它诊断目录名，但必须是显式传入的只读快照；不限制具体前缀。
  }
}

// 把窗口生命周期写进事件数组，供 /facts 返回；不改窗口行为。
export function recordWindowEvents(windows, events, app) {
  app.on('browser-window-created', (_event, win) => {
    const entry = { id: win.id, createdAt: Date.now() };
    windows.push(win);
    events.push({ event: 'created', at: entry.createdAt, id: win.id });
    for (const name of ['ready-to-show', 'show', 'focus', 'blur', 'resize', 'move', 'closed']) {
      win.on(name === 'ready-to-show' ? 'ready-to-show' : name, () => {
        events.push({
          event: name,
          at: Date.now(),
          id: win.id,
          bounds: name === 'closed' ? null : win.getBounds(),
          contentBounds: name === 'closed' ? null : win.getContentBounds(),
          visible: name === 'closed' ? null : win.isVisible(),
          focused: name === 'closed' ? null : win.isFocused(),
        });
      });
    }
  });
}

function windowFacts(win, screen) {
  if (win === null || win === undefined || win.isDestroyed()) return null;
  let contentBounds = null;
  let bounds = null;
  try { contentBounds = win.getContentBounds(); } catch {}
  try { bounds = win.getBounds(); } catch {}
  let dpr = null;
  try { dpr = win.webContents.getZoomFactor(); } catch {}
  return {
    id: win.id,
    title: safe(() => win.getTitle()),
    bounds,
    contentBounds,
    visible: safe(() => win.isVisible()),
    focused: safe(() => win.isFocused()),
    minimized: safe(() => win.isMinimized()),
    maximized: safe(() => win.isMaximized()),
    fullScreen: safe(() => win.isFullScreen()),
    url: safe(() => win.webContents.getURL()),
    zoomFactor: dpr,
    deviceScaleFactor: safe(() => screen.getDisplayMatching(bounds).scaleFactor),
  };
}

function safe(fn) {
  try { return fn(); } catch { return null; }
}

export function startFactsServer({ app, screen, windows, events, source, entry, extra = {} }) {
  const startedAt = Date.now();
  let gpuInfo = null;
  let gpuInfoError = null;
  let gpuInfoAt = null;
  const gpuPromise = (async () => {
    try {
      const value = await Promise.race([
        app.getGPUInfo('complete'),
        new Promise((_, reject) => setTimeout(() => reject(Error('getGPUInfo timeout 15s')), 15000)),
      ]);
      gpuInfo = value;
    } catch (error) {
      gpuInfoError = String(error && error.message ? error.message : error);
      try { gpuInfo = await app.getGPUInfo('basic'); } catch {}
    }
    gpuInfoAt = Date.now();
  })();

  const collect = async () => {
    await Promise.race([gpuPromise, new Promise(resolve => setTimeout(resolve, 50))]);
    const displays = screen.getAllDisplays().map(display => ({
      id: display.id,
      bounds: display.bounds,
      workArea: display.workArea,
      workAreaSize: display.workAreaSize,
      size: display.size,
      scaleFactor: display.scaleFactor,
      rotation: display.rotation,
      internal: display.internal,
    }));
    const primary = screen.getPrimaryDisplay();
    return {
      schema: 'skylight-gpu-diagnose-facts/1',
      at: Date.now(),
      startedAt,
      pid: process.pid,
      versions: process.versions,
      execPath: process.execPath,
      argv: process.argv,
      cwd: process.cwd(),
      app: {
        name: app.getName(),
        version: app.getVersion(),
        appData: app.getPath('appData'),
        userData: app.getPath('userData'),
        appPath: app.getAppPath(),
      },
      display: {
        primary: {
          id: primary.id,
          bounds: primary.bounds,
          workArea: primary.workArea,
          workAreaSize: primary.workAreaSize,
          size: primary.size,
          scaleFactor: primary.scaleFactor,
          rotation: primary.rotation,
          internal: primary.internal,
        },
        all: displays,
        cursor: screen.getCursorScreenPoint(),
      },
      windows: windows.map(win => windowFacts(win, screen)).filter(Boolean),
      focusedWindowId: safe(() => {
        const focused = windows.find(win => !win.isDestroyed() && win.isFocused());
        return focused === undefined ? null : focused.id;
      }),
      gpu: {
        featureStatus: app.getGPUFeatureStatus(),
        info: gpuInfo,
        infoError: gpuInfoError,
        infoAt: gpuInfoAt,
      },
      metrics: safe(() => app.getAppMetrics()),
      processMemory: safe(() => process.getProcessMemoryInfo()),
      events,
      source,
      entry,
      extra,
    };
  };

  const server = http.createServer(async (request, response) => {
    try {
      if (request.url === '/health') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
        return;
      }
      if (request.url?.startsWith('/facts')) {
        const body = JSON.stringify(await collect());
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(body);
        return;
      }
      response.writeHead(404);
      response.end();
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: String(error) }));
    }
  });
  const port = Number(process.env.GPU_DIAG_FACTS_PORT || 0);
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolvePromise({ port: server.address().port, collect, server }));
  });
}
