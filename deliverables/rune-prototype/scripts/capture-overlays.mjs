// 第三批基准实拍：安装版 Skylight 0.4.0 的设置/新建会话/设备抽屉/烧录中状态。
// UI 是安装版；Host 用 0.4.0 源码快照的 fixture（模拟串口 + 模拟烧录），隔离 profile。
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire('C:\\Users\\Administrator\\orca\\workspaces\\dsh-io-workbench\\rune-recon\\package.json');
const WebSocket = require('ws');

const REPO = 'C:\\Users\\Administrator\\orca\\workspaces\\dsh-io-workbench\\rune-recon';
const SNAP = 'D:\\rune-ref-snapshot';
const HOME = 'D:\\skylight-retest-round-ref';
const PROFILE = 'D:\\rune-ref-profile';
const OUT = 'D:\\rune-ref-work\\overlays';
const ELECTRON = join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const FIXTURE = join(REPO, 'scripts', 'runtime-perf', 'fixture.mjs');
const BASE_CONFIG = join(REPO, 'scripts', 'runtime-perf', 'runtime-perf.config.json');
const CONFIG = 'D:\\rune-ref-work\\runtime-perf-flash-slow.json';
const INSTALLED = 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight\\Skylight.exe';
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const THEME_KEY = 'io-workbench.shell.appearance';
const DEVICE_KEY = 'dsh.serial-log.devices.v1';
const SESSION_NAME = 'log viewport simulated serial';

mkdirSync(OUT, { recursive: true });
for (const dir of [HOME, PROFILE]) {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}
mkdirSync(HOME, { recursive: true });
mkdirSync(PROFILE, { recursive: true });
// 模拟烧录放慢到每步 800ms，便于截取“烧录中”中间态；不改产品代码。
const baseConfig = JSON.parse(readFileSync(BASE_CONFIG, 'utf8'));
baseConfig.flash.progressStepMs = 800;
writeFileSync(CONFIG, JSON.stringify(baseConfig, null, 2));

const marker = JSON.parse(readFileSync(join(SNAP, '.baseline-source.json'), 'utf8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const facts = { schema: 'skylight-installed-overlays/1', startedAt: new Date().toISOString(), steps: [] };
const step = (name, value = {}) => { facts.steps.push({ name, at: new Date().toISOString(), ...value }); console.log(name, JSON.stringify(value)); };

const devices = [
  {
    key: 'serial:USB\\VID_303A&PID_1001&MI_00\\7&1B84EADD&0&0000',
    transport: 'serial', label: 'COM20', name: '', deviceLabel: 'COM20', projectKey: '', dshSessionId: '',
    createdAt: null, lastUsedAt: 1797402003361, path: 'COM20',
    stableId: 'USB\\VID_303A&PID_1001&MI_00\\7&1B84EADD&0&0000', baudRate: 115200, kind: 'unknown',
    presencePolicy: 'intermittent', dataBits: 8, parity: 'none', stopBits: 1, flow: 'none',
    rts: false, dtr: false, autoReconnect: true,
  },
  {
    key: 'serial:USB\\VID_303A&PID_1001&MI_00\\7&2A87C208&0&0000',
    transport: 'serial', label: 'COM19', name: '', deviceLabel: 'COM19', projectKey: '', dshSessionId: '',
    createdAt: null, lastUsedAt: 1797402000000, path: 'COM19',
    stableId: 'USB\\VID_303A&PID_1001&MI_00\\7&2A87C208&0&0000', baudRate: 115200, kind: 'unknown',
    presencePolicy: 'intermittent', dataBits: 8, parity: 'none', stopBits: 1, flow: 'none',
    rts: false, dtr: false, autoReconnect: true,
  },
];

// ---------- fixture Host ----------
const hostEnv = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  RETEST_CONFIG_PATH: CONFIG,
  RETEST_SNAPSHOT_ROOT: SNAP,
  RETEST_EXPECT_LABEL: 'G',
  RETEST_EXPECT_COMMIT: marker.commit,
  RETEST_EXPECT_TREE: marker.tree,
  RETEST_EXPECT_ARCHIVE_SHA256: marker.archiveSha256,
  SKYLIGHT_HOME: HOME,
};
const host = spawn(ELECTRON, [FIXTURE], { env: hostEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
host.stdout.on('data', d => writeFileSync(join(OUT, 'fixture-stdout.log'), d, { flag: 'a' }));
host.stderr.on('data', d => writeFileSync(join(OUT, 'fixture-stderr.log'), d, { flag: 'a' }));
const ready = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('fixture ready timeout')), 30000);
  host.on('message', msg => { if (msg?.ready) { clearTimeout(timer); resolve(msg); } });
  host.on('exit', code => { clearTimeout(timer); reject(new Error(`fixture exited ${code}`)); });
});
step('fixture-ready', { url: ready.url, hostPid: ready.pid, home: ready.home });
const tokenHeader = 'x-skylight-token';

// ---------- installed app ----------
const appEnv = { ...process.env, SKYLIGHT_HOME: HOME, TEMP: join(PROFILE, 'temp'), TMP: join(PROFILE, 'temp') };
mkdirSync(join(PROFILE, 'temp'), { recursive: true });
const ud = join(PROFILE, 'ud');
const app = spawn(INSTALLED, [`--user-data-dir=${ud}`, '--remote-debugging-port=0'], { env: appEnv, stdio: 'ignore', windowsHide: true });
step('app-launched', { appPid: app.pid });
const portFile = join(ud, 'DevToolsActivePort');
for (let i = 0; i < 200 && !existsSync(portFile); i++) await sleep(100);
if (!existsSync(portFile)) throw new Error('DevToolsActivePort missing');
const [port] = readFileSync(portFile, 'utf8').trim().split('\n');
async function cdp(port) {
  for (let i = 0; i < 200; i++) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json());
      const page = pages.find(row => row.type === 'page');
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
        let seq = 0; const pending = new Map();
        ws.on('message', buffer => { const msg = JSON.parse(buffer); if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } });
        const send = async (method, params = {}) => {
          const id = ++seq;
          const reply = new Promise(resolve => pending.set(id, resolve));
          ws.send(JSON.stringify({ id, method, params }));
          const msg = await Promise.race([reply, sleep(20000).then(() => { throw new Error(`CDP timeout ${method}`); })]);
          if (msg.error) throw new Error(`CDP ${method}: ${JSON.stringify(msg.error)}`);
          return msg.result ?? {};
        };
        try { await send('Page.enable'); } catch {}
        return {
          close: () => ws.close(), send,
          evaluate: async expression => {
            const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
            return r.result?.value;
          },
        };
      }
    } catch {}
    await sleep(100);
  }
  throw new Error('CDP page timeout');
}
const debug = await cdp(Number(port));
const waitFor = async (expression, timeoutMs = 20000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await debug.evaluate(expression).catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`waitFor timeout: ${expression}`);
};
const shot = async name => {
  const { data } = await debug.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const path = join(OUT, `${name}.png`);
  writeFileSync(path, Buffer.from(data, 'base64'));
  step('screenshot', { name, path });
  return path;
};

await waitFor(`document.readyState === 'complete' && document.querySelector('#sh-content-slot') !== null`);
await waitFor(`document.body.innerText.includes('已连接')`, 15000).catch(() => null);
// 深色 + 两台夹具设备写入隔离 profile，再重载让两侧 store 生效。
await debug.evaluate(`localStorage.setItem(${JSON.stringify(THEME_KEY)}, 'dark');
localStorage.setItem(${JSON.stringify(DEVICE_KEY)}, ${JSON.stringify(JSON.stringify(devices))});
true`);
try { await debug.evaluate('location.reload()'); } catch {}
await sleep(1200);
await waitFor(`document.readyState === 'complete' && document.documentElement.getAttribute('data-sh-theme') === 'dark'`, 20000);
await waitFor(`document.body.innerText.includes('已连接')`, 15000).catch(() => null);
await sleep(1200);
const view = await debug.evaluate(`({ innerWidth, innerHeight, dpr: devicePixelRatio, theme: document.documentElement.getAttribute('data-sh-theme') })`);
step('renderer', view);
if (view.innerWidth !== 1280 || view.innerHeight !== 820 || view.dpr !== 1) throw new Error(`viewport ${view.innerWidth}x${view.innerHeight}@${view.dpr}`);

// ① 设置
await debug.evaluate(`document.querySelector('[data-dsl-action="toggle-settings"]')?.click()`);
await waitFor(`document.querySelector('[data-dsl-settings]') !== null`, 10000);
await sleep(600);
step('settings-text', { text: await debug.evaluate(`document.querySelector('[data-dsl-settings]')?.innerText?.slice(0, 500)`) });
await shot('O1-settings-dark-installed-0.4.0');
await debug.evaluate(`document.querySelector('[data-dsl-settings-scrim]')?.click()`);
await sleep(500);

// ①b 浅色设置（空背景）基准：先切浅色并重载，不建会话。
await debug.evaluate(`localStorage.setItem(${JSON.stringify(THEME_KEY)}, 'light'); true`);
try { await debug.evaluate('location.reload()'); } catch {}
await sleep(1200);
await waitFor(`document.readyState === 'complete' && document.documentElement.getAttribute('data-sh-theme') === 'light'`, 20000);
await waitFor(`document.body.innerText.includes('已连接')`, 15000).catch(() => null);
await sleep(800);
await debug.evaluate(`document.querySelector('[data-dsl-action="toggle-settings"]')?.click()`);
await waitFor(`document.querySelector('[data-dsl-settings]') !== null`, 10000);
await sleep(600);
await shot('O1b-settings-light-empty-installed-0.4.0');
await debug.evaluate(`document.querySelector('[data-dsl-settings-scrim]')?.click()`);
await sleep(400);
// 恢复深色，继续其余界面。
await debug.evaluate(`localStorage.setItem(${JSON.stringify(THEME_KEY)}, 'dark'); true`);
try { await debug.evaluate('location.reload()'); } catch {}
await sleep(1200);
await waitFor(`document.readyState === 'complete' && document.documentElement.getAttribute('data-sh-theme') === 'dark'`, 20000);
await waitFor(`document.body.innerText.includes('已连接')`, 15000).catch(() => null);
await sleep(800);

// ② 新建会话（0.4.0 内联侧栏卡）
await debug.evaluate(`document.querySelector('[data-sh-new-session="true"]')?.click()`);
await waitFor(`document.querySelector('[data-sh-new-sheet]') !== null || Array.from(document.querySelectorAll('[data-dsl-card]')).some(el => el.innerText.includes('新建会话'))`, 10000);
await sleep(600);
step('new-session-text', { text: await debug.evaluate(`(document.querySelector('[data-sh-new-sheet]') ?? Array.from(document.querySelectorAll('[data-dsl-card]')).find(el => el.innerText.includes('新建会话')))?.innerText?.slice(0, 600)`) });
await shot('O2-new-session-dark-installed-0.4.0');
await debug.evaluate(`(document.querySelector('[data-sh-new-action="cancel"]') ?? document.querySelector('[data-dsl-action="new-session-cancel"]'))?.click()`);
await sleep(500);

// ③ 设备抽屉（两台夹具设备）
await debug.evaluate(`document.querySelector('#sh-device-toggle')?.click()`);
await waitFor(`document.querySelector('#sh-device-toggle')?.getAttribute('aria-expanded') === 'true'`, 10000);
await sleep(700);
step('drawer-text', { text: await debug.evaluate(`document.body.innerText.slice(0, 800)`) });
await shot('O3-device-drawer-dark-installed-0.4.0');
await debug.evaluate(`document.querySelector('#sh-device-toggle')?.click()`);
await sleep(500);

// ④ 烧录中：建会话 → 点树行 → feed → flash
const rpc = async (action, params) => {
  const response = await fetch(new URL('/rpc', ready.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', [tokenHeader]: ready.token },
    body: JSON.stringify({ action, params, client: { kind: 'shell' } }),
  });
  const text = await response.text();
  return { status: response.status, json: JSON.parse(text) };
};
const open = await rpc('serial.open', { path: 'BENCH-SIMULATED', baudRate: 921600, projectKey: 'baseline-main', name: SESSION_NAME });
if (open.json?.ok !== true) throw new Error(`serial.open failed: ${JSON.stringify(open).slice(0, 300)}`);
// 先注入日志，再点开会话：空日志视口没有 .dsl-log-row，先等行会永远等不到。
const feed = new Promise(resolve => { host.on('message', msg => { if (msg?.id === 1) resolve(msg); }); });
host.send({ id: 1, command: 'feed', count: 1000, first: 0, delay: 2 });
await feed;
await sleep(500);
await waitFor(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).some(el => el.textContent.includes(${JSON.stringify(SESSION_NAME)}))`, 15000);
await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).find(el => el.textContent.includes(${JSON.stringify(SESSION_NAME)}))?.click()`);
await waitFor(`document.querySelectorAll('.dsl-log-row').length > 0`, 20000);
await sleep(800);
// 烧录中状态由 capture-flash.mjs 单独实拍（安装版 0.4.0 的 flashing 横幅只在前 ~600ms 出现，
// 这里直接进入浅色阶段，避免重复等待）。

// ⑤ 浅色设置（同一轮换主题再拍）
await debug.evaluate(`localStorage.setItem(${JSON.stringify(THEME_KEY)}, 'light'); true`);
try { await debug.evaluate('location.reload()'); } catch {}
await sleep(1200);
await waitFor(`document.readyState === 'complete' && document.documentElement.getAttribute('data-sh-theme') === 'light'`, 20000);
await waitFor(`document.body.innerText.includes('已连接')`, 15000).catch(() => null);
await sleep(1000);
await debug.evaluate(`document.querySelector('[data-dsl-action="toggle-settings"]')?.click()`);
await waitFor(`document.querySelector('[data-dsl-settings]') !== null`, 10000);
await sleep(600);
await shot('O1-settings-light-installed-0.4.0');
await debug.evaluate(`document.querySelector('[data-dsl-settings-scrim]')?.click()`);
await sleep(400);
await waitFor(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).some(el => el.textContent.includes(${JSON.stringify(SESSION_NAME)}))`, 15000).catch(() => null);
await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).find(el => el.textContent.includes(${JSON.stringify(SESSION_NAME)}))?.click()`);
await sleep(1500);
await shot('O5-log-active-light-installed-0.4.0');

facts.view = view;
facts.settings = { text: facts.steps.find(s => s.name === 'settings-text')?.text ?? null };
facts.newSession = { text: facts.steps.find(s => s.name === 'new-session-text')?.text ?? null };
facts.drawer = { text: facts.steps.find(s => s.name === 'drawer-text')?.text ?? null };
facts.flash = { text: facts.steps.find(s => s.name === 'flash-text')?.text ?? null };
writeFileSync(join(OUT, 'capture-overlays-facts.json'), JSON.stringify(facts, null, 2));

// ---------- 收尾 ----------
debug.close();
try {
  execFileSync(PS, ['-NoProfile', '-Command', `$p=Get-Process -Id ${app.pid} -ErrorAction SilentlyContinue; if ($p) { $p.CloseMainWindow() | Out-Null }`]);
} catch {}
await sleep(3000);
try { execFileSync('C:\\Windows\\System32\\taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
try { host.send({ id: 3, command: 'stop' }); } catch {}
await sleep(1500);
try { host.kill(); } catch {}
const leftovers = execFileSync(PS, ['-NoProfile', '-Command',
  "@(Get-Process -Name Skylight -ErrorAction SilentlyContinue | Select-Object Id,ProcessName) | ConvertTo-Json -Compress"], { encoding: 'utf8' }).trim();
step('cleanup', { leftovers });
writeFileSync(join(OUT, 'capture-overlays-facts.json'), JSON.stringify(facts, null, 2));
console.log('OVERLAYS_DONE', OUT);
