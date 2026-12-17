import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

/**
 * item 87：真实 Electron 关窗集成测试（真实 electron.exe + 真实 BrowserWindow + 真实 ws）。
 *
 * 夹具在 Electron 主进程里 import 真实的 `shell/main.mjs`，用 `SKYLIGHT_SHELL_NO_AUTOSTART=1`
 * 关掉模块自启，再自己注入 `launchHost` 指向本机临时假主机——不发现/拉起真实主机，不碰
 * `\\.\pipe\skylight.*`，也不读写真实 `%APPDATA%`：Chromium profile 用 `--user-data-dir`
 * 圈在临时目录，夹具里 `app.setPath('appData', 临时目录)`。
 *
 * 渲染层走生产 preload → `skylight:subscribe` 连假主机 `/events`；关窗时主进程先发
 * `host.shutdown`，假主机回执后在窗口销毁之后推一条迟到帧（scenario=message）或直接关
 * 掉事件连接（scenario=close）。修复前这两种都会在主进程 `WebContents.send` 抛
 * `TypeError: Object has been destroyed` 并拖住退出；修复后应干净退出、无未捕获异常。
 *
 * 关窗后 fixture 不立刻退出：`window-all-closed` 先保持进程存活，假主机把迟到帧/关闭连接
 * 全部发完并回执、主进程再跑一个事件循环窗口，fixture 才 `app.quit()`（评审 N-2 的时序
 * flake：否则基线行为下进程可能先退出，迟到帧根本没发出去，测试假绿）。
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const mainPath = join(repoRoot, 'shell', 'main.mjs');
const require = createRequire(import.meta.url);
let electronPath = null;
try {
  electronPath = require('electron');
} catch {
  electronPath = null;
}
const electronAvailable = typeof electronPath === 'string' && electronPath !== '' && existsSync(electronPath);

const isWsl = process.platform === 'linux' && Boolean(process.env.WSL_DISTRO_NAME);
const shell = (command, args) => execFileSync(command, args, { cwd: repoRoot, encoding: 'utf8' }).trim();
const toElectronPath = (path) => (isWsl ? shell('wslpath', ['-w', path]) : path);
const toFileUrl = (path) => {
  if (!isWsl) return pathToFileURL(path).href;
  const winPath = toElectronPath(path).replaceAll('\\', '/');
  return `file:///${winPath.split('/').map((segment, index) => (index === 0 ? segment : encodeURIComponent(segment))).join('/')}`;
};
const tempBase = () => {
  if (!isWsl) return tmpdir();
  const winTemp = shell('/mnt/c/Windows/System32/cmd.exe', ['/d', '/s', '/c', 'echo %TEMP%']);
  return shell('wslpath', ['-u', winTemp]);
};
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** 超时竞速并清掉定时器：否则落败的 10s 定时器会把 Node 进程多拖 10 秒才退出。 */
const withTimeout = async (promise, ms) => {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** 只清理本测试临时目录对应的 Windows Electron 进程（超时兜底；绝不碰 DSH/Orca）。 */
function killWindowsFixtureProcesses(root) {
  if (!isWsl) return;
  const winRoot = toElectronPath(root).replaceAll("'", "''");
  let output = '';
  try {
    output = execFileSync('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', [
      '-NoProfile', '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'electron.exe' -and $_.CommandLine -like '*${winRoot}*' } | Select-Object -ExpandProperty ProcessId`,
    ], { cwd: repoRoot, encoding: 'utf8' });
  } catch {
    return;
  }
  for (const line of output.split(/\r?\n/)) {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      execFileSync('/mnt/c/Windows/System32/taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // 进程可能已经退出。
    }
  }
}

async function startFakeHost(scenario) {
  const state = {
    eventsConnections: 0,
    shutdownRpc: 0,
    rpcActions: [],
    wsPaths: [],
    closedByHost: false,
    lateAttempted: false,
    lateCompleted: false,
    clients: new Set(),
  };
  const reply = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  // 夹具在 webContents destroyed 时通知假主机；收到通知再推迟到帧/关连接，才能稳定落在
  // 「窗口已销毁、进程还没退出」的那几十毫秒窗口里，不靠猜定时器。
  //
  // 返回的 promise 在这个场景的迟到帧/关闭连接**全部发完**（含 100ms 后的 terminate）后
  // 才 resolve：夹具等它再放行退出，避免基线行为下进程先退出、迟到帧根本没发出去而假绿。
  let lateDone = null;
  const triggerLate = () => {
    if (lateDone !== null) return lateDone;
    state.closedByHost = true;
    state.lateAttempted = true;
    lateDone = new Promise((resolve) => {
      if (scenario === 'message') {
        for (const ws of state.clients) {
          try {
            ws.send(JSON.stringify({ v: 1, seq: 99, at: 9, type: 'session.opened', data: { session: { id: 'late' } } }));
          } catch {
            // 连接可能已被主进程收尾。
          }
        }
      } else {
        for (const ws of state.clients) {
          try { ws.close(1001, 'host shutdown'); } catch { /* 已断开 */ }
        }
      }
      setTimeout(() => {
        for (const ws of state.clients) {
          try { ws.close(1001, 'host shutdown'); } catch { /* 已断开 */ }
        }
        setTimeout(() => {
          for (const ws of state.clients) {
            try { ws.terminate(); } catch { /* 已断开 */ }
          }
          state.lateCompleted = true;
          resolve();
        }, 100);
      }, scenario === 'message' ? 15 : 0);
    });
    return lateDone;
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      reply(res, 200, { ok: true, pid: 4242, state: 'running', protocol: 2 });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/fixture/webcontents-destroyed') {
      // 迟到帧/关闭连接发完再回执：夹具收到回执才 app.quit()，两件事的先后因此是确定的。
      void triggerLate().then(() => { reply(res, 200, { ok: true, late: 'sent' }); });
      return;
    }
    if (url.pathname !== '/rpc') {
      reply(res, 404, { ok: false, error: { code: 'host/not-found', message: `no ${url.pathname}` } });
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let envelope = {};
      try { envelope = JSON.parse(body); } catch { /* 按未知动作回执 */ }
      state.rpcActions.push(envelope.action);
      if (envelope.action === 'host.shutdown') {
        state.shutdownRpc += 1;
        reply(res, 200, { ok: true, value: { accepted: true, total: 0 } });
        // 真主机的收工不是瞬时的：等夹具在 webContents destroyed 时通知，再推迟到帧/关连接。
        return;
      }
      reply(res, 200, { ok: true, value: { sessions: [], projectKey: null, host: { state: 'running' }, ports: [] } });
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.wsPaths.push(url.pathname);
    state.clients.add(ws);
    ws.on('close', () => state.clients.delete(ws));
    if (url.pathname === '/events') {
      state.eventsConnections += 1;
      ws.send(JSON.stringify({
        v: 1, seq: 1, at: 1, type: 'sessions.reset', data: { sessions: [], projectKey: null, head: 1 },
      }));
    } else {
      ws.send(JSON.stringify({ type: 'ready', sessionId: url.searchParams.get('sessionId') }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    pushEvent(frame) {
      for (const ws of state.clients) {
        if (ws.readyState === 1) ws.send(JSON.stringify(frame));
      }
    },
    async stop() {
      for (const ws of state.clients) {
        try { ws.terminate(); } catch { /* 已断开 */ }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function fixtureSource({ appData, hostUrl, closeSignal }) {
  const appDataLiteral = JSON.stringify(toElectronPath(appData));
  const closeSignalLiteral = JSON.stringify(toElectronPath(closeSignal));
  return `import { app, BrowserWindow, ipcMain, session } from 'electron';
import { existsSync } from 'node:fs';
import { get } from 'node:http';

process.env.SKYLIGHT_SHELL_NO_AUTOSTART = '1';
const t0 = Date.now();
const log = (what, extra = '') => console.log(\`[fixture] \${Date.now() - t0}ms \${what} \${extra}\`);
process.on('uncaughtExceptionMonitor', (error) => log('uncaughtExceptionMonitor', String(error?.stack ?? error)));
app.setPath('appData', ${appDataLiteral});
app.on('before-quit', () => log('before-quit'));
app.on('will-quit', () => log('will-quit'));
app.on('quit', () => log('quit'));
// 关窗后先别退出：等假主机确认迟到帧/关闭连接已经发完、主进程也有机会处理这一轮，再放行
// 退出。否则基线行为下进程可能先退出、迟到帧根本到不了 WebContents，测试会假绿（评审 N-2）。
app.on('window-all-closed', () => log('window-all-closed-hold'));
const { createElectronShell } = await import(${JSON.stringify(toFileUrl(mainPath))});

createElectronShell({
  electron: { app, BrowserWindow, ipcMain, session },
  argv: ['electron', 'shell/main.mjs', '--shell=auto'],
  launchHost: async () => ({ ok: true, mode: 'attach', pid: 4242, url: ${JSON.stringify(hostUrl)}, token: 'test-token' }),
  warn: (message) => log('warn', message),
}).then((shell) => {
  log('shell-created');
  const timer = setInterval(() => {
    const live = shell.window();
    const win = live && typeof live === 'object' ? (live.window ?? live) : null;
    if (win && !win.__hooked) {
      win.__hooked = true;
      log('window-hooked');
      win.on('close', () => log('window-close-event'));
      win.on('closed', () => log('window-closed-event'));
      win.webContents.on('destroyed', () => {
        log('webcontents-destroyed');
        const req = get(${JSON.stringify(`${hostUrl}/fixture/webcontents-destroyed`)}, (res) => {
          res.resume();
          res.on('end', () => {
            log('late-confirmed');
            // 回执 = 假主机的迟到帧/关闭连接已全部发出；再留一个事件循环窗口给主进程处理。
            setTimeout(() => {
              log('quit-after-late');
              app.quit();
            }, 150);
          });
        });
        req.on('error', () => {
          log('late-confirm-error');
          setTimeout(() => app.quit(), 150);
        });
      });
      win.webContents.on('did-finish-load', () => log('did-finish-load'));
      win.webContents.on('did-fail-load', (_event, code, desc) => log('did-fail-load', \`\${code} \${desc}\`));
      win.webContents.on('preload-error', (_event, preloadPath, error) => log('preload-error', \`\${preloadPath} \${error?.stack ?? error}\`));
      win.webContents.on('render-process-gone', (_event, details) => log('render-process-gone', JSON.stringify(details)));
      win.once('ready-to-show', () => log('ready-to-show'));
    }
    if (win && !win.__closeRequested && existsSync(${closeSignalLiteral})) {
      win.__closeRequested = true;
      clearInterval(timer);
      log('close-signal-seen');
      win.close();
    }
  }, 20);
}).catch((error) => {
  log('fatal', String(error?.stack ?? error));
  app.exit(1);
});
`;
}

async function runCloseScenario(t, scenario) {
  const root = mkdtempSync(join(tempBase(), 'skylight-close-electron-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const appData = join(root, 'appdata');
  const userData = join(root, 'ud');
  const fixtureDir = join(root, 'fixture');
  mkdirSync(appData, { recursive: true });
  mkdirSync(userData, { recursive: true });
  mkdirSync(fixtureDir, { recursive: true });
  const closeSignal = join(fixtureDir, 'close.signal');
  const fixtureFile = join(fixtureDir, 'main.mjs');

  const host = await startFakeHost(scenario);
  let child = null;
  let stdout = '';
  let stderr = '';
  try {
    writeFileSync(fixtureFile, fixtureSource({ appData, hostUrl: host.url, closeSignal }), 'utf8');
    child = spawn(
      electronPath,
      [`--user-data-dir=${toElectronPath(userData)}`, toElectronPath(fixtureFile)],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let exited = false;
    const exitPromise = new Promise((resolve) => {
      child.on('exit', (code, signal) => { exited = true; resolve({ code, signal }); });
      child.on('error', (error) => { exited = true; resolve({ error }); });
    });

    // 生产 preload 在渲染层挂载后自动发 skylight:subscribe，假主机应收到 /events 连接。
    const deadline = Date.now() + 15_000;
    while (host.state.eventsConnections === 0 && !exited && Date.now() < deadline) await delay(25);
    if (host.state.eventsConnections === 0) {
      const early = await withTimeout(exitPromise, 100);
      return { result: early, stdout, stderr, state: host.state };
    }
    // 窗口活着时先推一条正常事件，再发关窗信号（夹具调用 win.close()，走生产 close 处理器）。
    host.pushEvent({ v: 1, seq: 2, at: 2, type: 'session.opened', data: { session: { id: 's1' } } });
    await delay(200);
    writeFileSync(closeSignal, 'close', 'utf8');

    const result = await withTimeout(exitPromise, 10_000);
    if (result.timeout === true) {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      await withTimeout(exitPromise, 2000);
      // WSL 里 child.kill 只杀 Linux interop 壳，Windows 上的 electron.exe 可能还活着；
      // 超时路径必须无条件按临时目录清一次 Windows 进程树。
      killWindowsFixtureProcesses(root);
      await withTimeout(exitPromise, 1000);
    }
    return { result, stdout, stderr, state: host.state };
  } finally {
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      await delay(300);
    }
    // 正常退出也兜一次：避免 WSL interop 壳先报 exit、Windows 进程残留锁住临时目录。
    killWindowsFixtureProcesses(root);
    await host.stop();
  }
}

for (const scenario of ['message', 'close']) {
  test(`real Electron: 关窗后主机迟到的 ${scenario === 'message' ? '事件帧' : '关闭帧'} 不抛 Object has been destroyed 且进程干净退出`, { skip: !electronAvailable }, async (t) => {
    const { result, stdout, stderr, state } = await runCloseScenario(t, scenario);
    const combined = `${stdout}\n${stderr}`;
    assert.equal(result.timeout, undefined, `关窗后 Electron 应自然退出，不能挂住；stdout=${stdout.slice(-3000)} stderr=${stderr.slice(-2000)}`);
    assert.equal(result.error, undefined, `Electron 启动失败：${result.error}`);
    assert.equal(result.code, 0, `Electron 应以 0 退出；stdout=${stdout.slice(-3000)} stderr=${stderr.slice(-2000)}`);
    assert.doesNotMatch(combined, /Object has been destroyed/);
    assert.doesNotMatch(stdout, /uncaughtExceptionMonitor/);
    assert.equal(state.eventsConnections >= 1, true, `渲染层应连上 /events；stdout=${stdout.slice(-3000)}`);
    assert.deepEqual(state.wsPaths.filter((pathname) => pathname === '/events').length >= 1, true);
    assert.equal(state.shutdownRpc >= 1, true, '关窗应走 host.shutdown');
    assert.equal(state.closedByHost, true, '假主机应发出迟到帧/关闭连接');
    assert.equal(state.lateAttempted, true, '假主机确实尝试发出迟到帧/关闭连接');
    assert.equal(state.lateCompleted, true, '迟到帧/关闭连接的发完回执必须真的送达夹具');
    assert.match(stdout, /window-all-closed-hold/, '关窗后进程保持存活，等迟到帧发完');
    assert.match(stdout, /late-confirmed/, '夹具收到假主机的迟到帧发完回执');
    assert.match(stdout, /quit-after-late/, '确认之后才放行退出');
    assert.match(stdout, /did-finish-load/);
    assert.match(stdout, /webcontents-destroyed/);
    assert.match(stdout, /window-closed-event/);
    assert.doesNotMatch(stdout, /\[fixture\] fatal/);
    assert.doesNotMatch(stdout, /preload-error/);
  });
}
