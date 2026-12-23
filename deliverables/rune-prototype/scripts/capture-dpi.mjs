// 用安装版 Skylight 0.4.0 + 0.4.0 源码快照的 fixture Host（模拟串口）实拍闸门参考。
// 隔离：临时 SKYLIGHT_HOME / user-data-dir / HOME，不碰真实用户数据与现有 Host。
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire('C:\\Users\\Administrator\\orca\\workspaces\\dsh-io-workbench\\rune-recon\\package.json');
const WebSocket = require('ws');

const REPO = 'C:\\Users\\Administrator\\orca\\workspaces\\dsh-io-workbench\\rune-recon';
const SNAP = 'D:\\rune-ref-snapshot';
const HOME = 'D:\\skylight-retest-round-ref';
const PROFILE = 'D:\\rune-ref-profile';
const OUT = 'D:\\rune-ref-work\\dpi';
const SCALE = process.env.REF_DPR ?? '1.5';
const ELECTRON = join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const FIXTURE = join(REPO, 'scripts', 'runtime-perf', 'fixture.mjs');
const CONFIG = join(REPO, 'scripts', 'runtime-perf', 'runtime-perf.config.json');
const INSTALLED = 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight\\Skylight.exe';
const PROJECT = 'baseline-main';
const SESSION_NAME = 'log viewport simulated serial';
const LINE_COUNT = 1000;

mkdirSync(OUT, { recursive: true });
// 每次全新 home/profile，保证空态与可复现
for (const dir of [HOME, PROFILE]) {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}
mkdirSync(HOME, { recursive: true });
mkdirSync(PROFILE, { recursive: true });
const marker = JSON.parse(readFileSync(join(SNAP, '.baseline-source.json'), 'utf8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const facts = { schema: 'skylight-installed-ref-capture/1', startedAt: new Date().toISOString(), steps: [] };
const step = (name, value = {}) => { facts.steps.push({ name, at: new Date().toISOString(), ...value }); console.log(name, JSON.stringify(value)); };
const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const realDataFingerprint = () => {
  try {
    const raw = execFileSync(ps, ['-NoProfile', '-Command',
      "$dirs=@(\"$env:APPDATA\\Skylight\",\"$env:LOCALAPPDATA\\skylight\"); $out=@(); foreach($d in $dirs){ if(Test-Path -LiteralPath $d){ $f=Get-ChildItem -LiteralPath $d -Force -Recurse -File -ErrorAction SilentlyContinue; $out += [pscustomobject]@{dir=$d;files=@($f).Count;bytes=[int64](@($f)|Measure-Object Length -Sum).Sum} } else { $out += [pscustomobject]@{dir=$d;files=0;bytes=0} } }; ConvertTo-Json -InputObject $out -Compress",
    ], { encoding: 'utf8' }).trim();
    return JSON.parse(raw);
  } catch (error) { return { error: String(error) }; }
};
const realDataBefore = realDataFingerprint();
step('real-data-before', { value: realDataBefore });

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
const rootToken = ready.token;
step('fixture-ready', { url: ready.url, hostPid: ready.pid, home: ready.home });

// ---------- installed app ----------
// 不覆盖 HOME/USERPROFILE：Host 管道名来自 os.homedir()，fixture Host 用真实 homedir 监听；
// 覆盖会让壳算出另一条管道，只能看到共享 home 里的 host.lock.json 而报 host/already-running。
// 隔离靠 --user-data-dir + SKYLIGHT_HOME（Host 数据/发现文件），TEMP 只放临时文件。
const appEnv = {
  ...process.env,
  SKYLIGHT_HOME: HOME,
  TEMP: join(PROFILE, 'temp'),
  TMP: join(PROFILE, 'temp'),
};
mkdirSync(join(PROFILE, 'temp'), { recursive: true });
const ud = join(PROFILE, 'ud');
const app = spawn(INSTALLED, [`--user-data-dir=${ud}`, '--remote-debugging-port=0', `--force-device-scale-factor=${SCALE}`], { env: appEnv, stdio: 'ignore', windowsHide: true });
step('app-launched', { appPid: app.pid, userDataDir: ud });

// 断言没有安装版自己的 Host 子进程（附着成功）
const childHosts = () => {
  try {
    const raw = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-Command',
      "@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Skylight.exe' -and $_.CommandLine -match 'app.asar.*app.main.mjs' }) | ConvertTo-Json -Compress"], { encoding: 'utf8' }).trim();
    return raw === '' ? [] : JSON.parse(raw);
  } catch { return []; }
};

const portFile = join(ud, 'DevToolsActivePort');
for (let i = 0; i < 200 && !existsSync(portFile); i++) await sleep(100);
if (!existsSync(portFile)) throw new Error('DevToolsActivePort missing');
const [port] = readFileSync(portFile, 'utf8').trim().split('\n');
const cdpPort = Number(port);
step('cdp-port', { cdpPort, ownHostChildren: childHosts() });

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
const debug = await cdp(cdpPort);
const waitFor = async (expression, timeoutMs = 20000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await debug.evaluate(expression);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`waitFor timeout: ${expression}`);
};
await waitFor(`document.readyState === 'complete' && document.querySelector('#sh-content-slot') !== null`);
await waitFor(`document.body.innerText.includes('已连接')`, 15000).catch(() => null);
await sleep(1200);

// 新 profile 默认跟随系统（本机系统为浅色）；闸门基准是深色，显式落一次深色并重载。
let theme = await debug.evaluate(`document.documentElement.getAttribute('data-sh-theme')`);
if (theme !== 'dark') {
  await debug.evaluate(`localStorage.setItem('io-workbench.shell.appearance','dark'); true`);
  try { await debug.evaluate('location.reload()'); } catch {}
  await sleep(1000);
  await waitFor(`document.readyState === 'complete' && document.documentElement.getAttribute('data-sh-theme') === 'dark'`, 20000);
  await waitFor(`document.body.innerText.includes('已连接')`, 15000).catch(() => null);
  await sleep(1500);
  theme = 'dark';
  step('theme-forced-dark', { theme });
}

const view = await debug.evaluate(`(() => ({
  title: document.title,
  href: location.href,
  innerWidth, innerHeight, dpr: devicePixelRatio,
  theme: document.documentElement.getAttribute('data-sh-theme'),
  bg0: getComputedStyle(document.documentElement).getPropertyValue('--sh-bg-0').trim(),
  bodyText: document.body.innerText.slice(0, 400),
  ownHostChildren: ${JSON.stringify(childHosts())}
}))()`);
step('renderer', view);
if (view.innerWidth !== 1280 || view.innerHeight !== 820) {
  // 本机屏幕 1920×1080：安装版在 DPR>1 时被工作区钳制，拿不到 1280×820 的逻辑视口。
  // 记录实际视口后继续拍，作为“高 DPI 被屏幕钳制”的证据；不当作 1:1 闸门。
  step('viewport-clamped', { innerWidth: view.innerWidth, innerHeight: view.innerHeight, dpr: view.dpr });
}
if (view.dpr !== Number(SCALE)) throw new Error(`devicePixelRatio ${view.dpr}, expected ${SCALE}`);

const shot = async name => {
  const { data } = await debug.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const path = join(OUT, `${name}.png`);
  writeFileSync(path, Buffer.from(data, 'base64'));
  step('screenshot', { name, path });
  return path;
};

// ---------- idle 参考（空态，未建会话） ----------
await sleep(800);
await shot(`D${SCALE}-idle-installed-0.4.0`);

// ---------- 建会话 + 注入 1000 行 ----------
const rpc = async body => {
  const response = await fetch(new URL('/rpc', ready.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-skylight-token': rootToken },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json().catch(() => null) };
};
const tokenHeader = 'x-skylight-token'; // host/protocol.js TOKEN_HEADER
const open = await fetch(new URL('/rpc', ready.url), {
  method: 'POST',
  headers: { 'content-type': 'application/json', [tokenHeader]: rootToken },
  body: JSON.stringify({ action: 'serial.open', params: { path: 'BENCH-SIMULATED', baudRate: 921600, projectKey: PROJECT, name: SESSION_NAME }, client: { kind: 'shell' } }),
}).then(async r => ({ status: r.status, body: await r.text() }));
step('serial-open', open);
if (open.status !== 200) throw new Error(`serial.open HTTP ${open.status}: ${open.body.slice(0, 300)}`);
const opened = JSON.parse(open.body);
if (opened.ok !== true) throw new Error(`serial.open failed: ${open.body.slice(0, 300)}`);
const sessionId = opened.value.session.id;

const feedReply = new Promise(resolve => {
  host.on('message', msg => { if (msg?.id === 1) resolve(msg); });
});
host.send({ id: 1, command: 'feed', count: LINE_COUNT, first: 0, delay: 2 });
const fed = await feedReply;
step('feed', { sessionId, injectedLines: fed?.value?.injectedLines, deliveredBytes: fed?.value?.deliveredBytes });

// 等树里出现会话，点击
await waitFor(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).some(el => el.textContent.includes(${JSON.stringify(SESSION_NAME)}))`, 15000);
await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).find(el => el.textContent.includes(${JSON.stringify(SESSION_NAME)}))?.click()`);
await waitFor(`document.querySelectorAll('.dsl-log-row').length > 0`, 20000);
await waitFor(`document.body.innerText.includes('1,000 行')`, 20000).catch(() => null);
await sleep(2500);
const logState = await debug.evaluate(`(() => {
  const log = document.querySelector('.dsl-log');
  return { rows: document.querySelectorAll('.dsl-log-row').length, scrollTop: log?.scrollTop, scrollHeight: log?.scrollHeight, clientHeight: log?.clientHeight,
    header: document.querySelector('.dsl-pane-actions')?.innerText?.slice(0, 200),
    above: document.querySelector('[data-dsl-folded-lines]')?.innerText ?? null,
    below: document.querySelector('[data-dsl-follow-lines]')?.innerText ?? null,
    tree: Array.from(document.querySelectorAll('[data-sh-tree-row]')).map(el => el.innerText) };
})()`);
step('log-active', logState);

// S04：滚到顶（停跟后的顶部态）
await debug.evaluate(`(() => { const log = document.querySelector('.dsl-log'); if (log) { log.scrollTop = 0; log.dispatchEvent(new Event('scroll', { bubbles: true })); } })()`);
await sleep(800);
await shot(`D${SCALE}-log-active-installed-0.4.0`);

// S05：滚到底
await debug.evaluate(`(() => { const log = document.querySelector('.dsl-log'); if (log) { log.scrollTop = log.scrollHeight; log.dispatchEvent(new Event('scroll', { bubbles: true })); } })()`);
await sleep(800);
await shot(`D${SCALE}-log-scrolled-installed-0.4.0`);

const finalState = await debug.evaluate(`(() => {
  const log = document.querySelector('.dsl-log');
  return { scrollTop: log?.scrollTop, scrollHeight: log?.scrollHeight, clientHeight: log?.clientHeight,
    above: document.querySelector('[data-dsl-folded-lines]')?.innerText ?? null,
    below: document.querySelector('[data-dsl-follow-lines]')?.innerText ?? null,
    header: document.querySelector('.dsl-pane-actions')?.innerText?.slice(0, 200) };
})()`);
step('log-bottom', finalState);
facts.rendererFacts = view;
facts.log = { active: logState, bottom: finalState };
facts.fixture = { url: ready.url, hostPid: ready.pid, snapshot: marker };
facts.ownHostChildren = childHosts();
writeFileSync(join(OUT, 'capture-facts.json'), JSON.stringify(facts, null, 2));

// ---------- 收尾 ----------
debug.close();
try {
  execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-Command',
    `$p=Get-Process -Id ${app.pid} -ErrorAction SilentlyContinue; if ($p) { $p.CloseMainWindow() | Out-Null }`]);
} catch {}
await sleep(3000);
try { execFileSync('C:\\Windows\\System32\\taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
try { host.send({ id: 2, command: 'stop' }); } catch {}
await sleep(1500);
try { host.kill(); } catch {}
const leftovers = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-Command',
  "@(Get-Process -Name Skylight -ErrorAction SilentlyContinue | Select-Object Id,ProcessName) | ConvertTo-Json -Compress"], { encoding: 'utf8' }).trim();
step('cleanup', { leftovers });
step('real-data-after', { value: realDataFingerprint() });
writeFileSync(join(OUT, 'capture-facts.json'), JSON.stringify(facts, null, 2));
console.log('CAPTURE_DONE', OUT);
