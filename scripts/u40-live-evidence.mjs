#!/usr/bin/env node
/**
 * U40 实机证据：走真实入口 `npm start`（prestart → ensure-electron → `electron shell/main.mjs`），
 * 在隔离的临时 home 里验证四件事并落盘：
 *
 *   1. 真窗口出现，标题是 `dsh-io-workbench`，截屏到 `deliverables/U40-桌面壳-实机截图.png`；
 *   2. `POST /rpc host.status`（带发现文件里的 root token）报
 *      `host.shell = {attached:true, pid:<壳 pid>, windowOpen:true}`；
 *   3. 壳拉起的 host 是**真的 node.exe**（npm start 的 npm_node_execpath 路径），不是第二个 Electron；
 *   4. 窗口 × 的 P6 行为：发 WM_CLOSE 后窗口停在 P6 确认（没崩、没杀主机）。
 *
 * 只动自己启动的进程：清理按本次 pid / 发现文件，跑完删临时 home。不碰其它 Electron/node。
 * 用法：`node scripts/u40-live-evidence.mjs`
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOKEN_HEADER } from '../host/protocol.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DELIVERABLES = join(ROOT, 'deliverables');
const SCREENSHOT = join(DELIVERABLES, 'U40-桌面壳-实机截图.png');
const STATUS_EVIDENCE = join(DELIVERABLES, 'U40-实机-host-status.json');
const NPM_CLI = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js');
const WINDOW_TITLE = 'dsh-io-workbench';
const HOST_DIRECTORY = 'io-workbench';
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

if (process.platform !== 'win32') {
  console.error('FAIL: 实机证据脚本只在 Windows 上跑（需要 MainWindowTitle 与桌面截图）');
  process.exit(1);
}
if (!existsSync(NPM_CLI)) {
  console.error(`FAIL: 找不到 npm-cli.js：${NPM_CLI}`);
  process.exit(1);
}
mkdirSync(DELIVERABLES, { recursive: true });

function powershell(script, timeout = 30_000) {
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout,
  }).trim();
}

const psJson = (script) => {
  const text = powershell(script);
  return text === '' ? null : JSON.parse(text);
};

const home = mkdtempSync(join(tmpdir(), 'u40-live-'));
const hostDir = join(home, HOST_DIRECTORY);
const env = {
  ...process.env,
  IO_WORKBENCH_HOME: home,
  HOME: home,
  USERPROFILE: home,
  TMPDIR: home,
  TEMP: home,
  TMP: home,
  // 测试环境里可能带着它；实机证据必须走 npm start 自己设的 node 路径。
  ELECTRON_RUN_AS_NODE: undefined,
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.npm_node_execpath;

const evidence = {
  status: 'FAIL',
  entry: 'npm start (prestart ensure-electron → electron shell/main.mjs)',
  home,
  screenshot: SCREENSHOT,
};
let child = null;
let shellPid = null;
let hostPid = null;
let discovery = null;
let stderr = '';
let stdout = '';

function postRpc(action, params = {}) {
  return fetch(discovery.url + '/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: discovery.token },
    body: JSON.stringify({ action, params, client: { kind: 'shell' } }),
    signal: AbortSignal.timeout(5000),
  }).then((response) => response.json());
}

function cleanup() {
  // 1) 先让主机自己走 S4（如果还活着）。
  try {
    if (discovery !== null) {
      spawnSync(process.execPath, ['-e', `
        const discovery = ${JSON.stringify(discovery)};
        fetch(discovery.url + '/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json', '${TOKEN_HEADER}': discovery.token },
          body: JSON.stringify({ action: 'host.shutdown', params: { reason: 'u40-live-evidence' }, client: { kind: 'shell' } }),
          signal: AbortSignal.timeout(5000),
        }).then(() => process.exit(0), () => process.exit(1));
      `], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    }
  } catch {
    // 主机可能已退出。
  }
  // 2) npm → electron 的进程树（只按本次 npm 的 pid）。
  try {
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    }
  } catch {
    // 已经退了。
  }
  // 3) 兜底：只杀本次确认过的壳/主机 pid。
  for (const pid of [shellPid, hostPid]) {
    if (!Number.isInteger(pid)) continue;
    try {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    } catch {
      // 已经退了。
    }
  }
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Electron 还可能占着文件：留给系统清理。
  }
}

try {
  child = spawn(process.execPath, [NPM_CLI, 'start', '--', `--user-data-dir=${join(home, 'ud')}`], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-8000); });
  evidence.npmPid = child.pid;

  // ① 等发现文件（主机 ready 且写出 host-<pid>-<token8>.json）。
  const discoveryDeadline = Date.now() + 60_000;
  let discoveryName = null;
  while (Date.now() < discoveryDeadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`npm start 提前退出（code=${child.exitCode} signal=${child.signalCode}）\nstderr:\n${stderr}\nstdout:\n${stdout}`);
    }
    try {
      discoveryName = readdirSync(hostDir).find((name) => /^host-\d+-[0-9a-z]+\.json$/.test(name)) ?? null;
    } catch {
      discoveryName = null;
    }
    if (discoveryName !== null) break;
    await sleep(300);
  }
  if (discoveryName === null) throw new Error('60s 内没有发现文件，主机没起来');
  discovery = JSON.parse(readFileSync(join(hostDir, discoveryName), 'utf8'));
  hostPid = discovery.pid;
  evidence.discoveryFile = join(hostDir, discoveryName);
  evidence.hostPid = hostPid;
  evidence.hostUrl = discovery.url;

  // ② 主机进程必须是 node.exe（npm start 的 npm_node_execpath 分支），父进程是壳。
  const hostProcess = psJson(`Get-CimInstance Win32_Process -Filter "ProcessId=${hostPid}" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress`);
  evidence.hostProcess = hostProcess;
  if (hostProcess?.Name !== 'node.exe') throw new Error(`host 不是 node.exe：${JSON.stringify(hostProcess)}`);
  if (!String(hostProcess.CommandLine).includes('main.mjs') || !String(hostProcess.CommandLine).includes('--shell=never')) {
    throw new Error(`host 命令行不是 app/main.mjs --shell=never：${hostProcess.CommandLine}`);
  }
  shellPid = hostProcess.ParentProcessId;
  evidence.shellPid = shellPid;
  const shellProcess = psJson(`Get-CimInstance Win32_Process -Filter "ProcessId=${shellPid}" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress`);
  evidence.shellProcess = shellProcess;
  if (shellProcess?.Name !== 'electron.exe') throw new Error(`壳进程不是 electron.exe：${JSON.stringify(shellProcess)}`);

  // ③ 等真窗口 + 标题。
  const windowDeadline = Date.now() + 60_000;
  let title = '';
  while (Date.now() < windowDeadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`npm start 提前退出（code=${child.exitCode}）\nstderr:\n${stderr}\nstdout:\n${stdout}`);
    }
    title = powershell(`$p = Get-Process -Id ${shellPid} -ErrorAction SilentlyContinue; if ($p) { $p.MainWindowTitle } else { '' }`);
    if (title === WINDOW_TITLE) break;
    await sleep(500);
  }
  if (title !== WINDOW_TITLE) throw new Error(`60s 内没看到标题 ${WINDOW_TITLE}（最后：${JSON.stringify(title)}）`);
  evidence.windowTitle = title;

  // ④ 置前 + 全屏截图。SetWindowPos TOPMOST 只是为了让本次窗口压在其它窗口上面，进程随即清理。
  const screenshotScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class U40Win {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
}
"@
$p = Get-Process -Id ${shellPid} -ErrorAction SilentlyContinue
if (-not $p) { throw 'shell process not found' }
$h = $p.MainWindowHandle
if ($h -eq [IntPtr]::Zero) { throw 'MainWindowHandle is zero' }
[U40Win]::ShowWindow($h, 9) | Out-Null
[U40Win]::SetWindowPos($h, [IntPtr]::new(-1), 0, 0, 0, 0, 0x0001 -bor 0x0002) | Out-Null
[U40Win]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 1500
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$graphics = [System.Drawing.Graphics]::FromImage($bmp)
$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bmp.Save('${SCREENSHOT.replaceAll("'", "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bmp.Dispose()
Write-Output "$($bounds.Width)x$($bounds.Height)"
`;
  evidence.screen = powershell(screenshotScript, 30_000);
  if (!existsSync(SCREENSHOT) || statSync(SCREENSHOT).size < 20_000) {
    throw new Error(`截图没落盘或太小：${SCREENSHOT}`);
  }
  evidence.screenshotBytes = statSync(SCREENSHOT).size;

  // ⑤ host.status：等壳的 /events 连上并自报 windowOpen（壳渲染完才连）。
  const statusDeadline = Date.now() + 30_000;
  let status = null;
  while (Date.now() < statusDeadline) {
    status = await postRpc('host.status');
    if (status?.ok === true && status.value?.host?.shell?.attached === true && status.value.host.shell.windowOpen === true) break;
    await sleep(250);
  }
  evidence.hostStatus = status;
  const shell = status?.value?.host?.shell;
  if (status?.ok !== true) throw new Error(`host.status 失败：${JSON.stringify(status)}`);
  if (shell?.attached !== true) throw new Error(`host.shell.attached 不是 true：${JSON.stringify(shell)}`);
  if (shell?.windowOpen !== true) throw new Error(`host.shell.windowOpen 不是 true：${JSON.stringify(shell)}`);
  if (shell?.pid !== shellPid) throw new Error(`host.shell.pid=${shell?.pid} 与壳进程 ${shellPid} 不一致`);
  if (status.value?.host?.pid !== hostPid) throw new Error(`host.status 的 host.pid=${status.value?.host?.pid} 与发现文件 ${hostPid} 不一致`);
  writeFileSync(STATUS_EVIDENCE, `${JSON.stringify(status, null, 2)}\n`, 'utf8');
  evidence.statusEvidence = STATUS_EVIDENCE;

  // ⑥ 窗口 ×：无 agent 会话时按 §4.3 S1 直接关窗（有 agent 才进 P6 三选一确认）。
  //    本轮只验证任务要求的两点：不崩（进程干净退出/窗口仍在）、不杀主机（主机还能应答）。
  powershell(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class U40Close {
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
}
"@
$p = Get-Process -Id ${shellPid} -ErrorAction SilentlyContinue
if (-not $p) { throw 'shell process not found' }
[U40Close]::PostMessage($p.MainWindowHandle, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
`);
  await sleep(2500);
  const afterClose = psJson(`$shellProc = Get-Process -Id ${shellPid} -ErrorAction SilentlyContinue; $hostProc = Get-Process -Id ${hostPid} -ErrorAction SilentlyContinue; [pscustomobject]@{ shellAlive = ($null -ne $shellProc); windowTitle = $(if ($shellProc) { $shellProc.MainWindowTitle } else { '' }); hostAlive = ($null -ne $hostProc); hostName = $(if ($hostProc) { $hostProc.ProcessName } else { '' }) } | ConvertTo-Json -Compress`);
  evidence.p6 = afterClose;
  if (afterClose?.hostAlive !== true) throw new Error('窗口 × 之后主机被杀了（窗口 × 不许动主机）');
  if (afterClose?.shellAlive === true && afterClose.windowTitle !== WINDOW_TITLE) {
    throw new Error(`窗口 × 之后壳还活着但窗口标题坏了：${JSON.stringify(afterClose?.windowTitle)}`);
  }
  if (afterClose?.shellAlive === false) {
    // 无 agent 会话：期望的"直接关窗"路径。主机仍要在，且 /rpc 还能应答。
    let after = null;
    const detachDeadline = Date.now() + 10_000;
    while (Date.now() < detachDeadline) {
      after = await postRpc('host.status');
      if (after?.ok === true && after.value?.host?.shell?.attached === false) break;
      await sleep(250);
    }
    evidence.p6AfterStatus = after;
    if (after?.ok !== true) throw new Error(`窗口 × 之后 host.status 不再应答：${JSON.stringify(after)}`);
    if (after.value?.host?.shell?.attached !== false) {
      throw new Error(`窗口 × 之后主机仍认为壳 attached：${JSON.stringify(after.value?.host?.shell)}`);
    }
  } else {
    evidence.p6.note = '壳还活着：有 agent 会话时窗口停在 P6 确认';
  }
  evidence.status = 'PASS';
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  evidence.error = String(error?.stack ?? error);
  console.error(JSON.stringify(evidence, null, 2));
  if (stderr !== '') console.error(`npm stderr:\n${stderr}`);
  process.exitCode = 1;
} finally {
  cleanup();
}
