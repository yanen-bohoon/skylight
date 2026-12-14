#!/usr/bin/env node
/**
 * U40 桌面壳冒烟：**真实**启动 `electron shell/main.mjs`，等真窗口出现，用 PowerShell 读
 * `MainWindowTitle` 断言它是 `dsh-io-workbench`；随后用发现文件里的 root token 发
 * `host.shutdown` 收掉主机，再清掉 Electron 进程树与临时目录。
 *
 * 退出码：0 = PASS 或明确的 SKIP（打印原因，不静默）；1 = FAIL。
 * 用法：`node scripts/smoke-shell.mjs`
 *
 * 为什么是独立的脚本而不是单元测试：它需要的不是断言技巧，而是一台有交互桌面的 Windows。
 * CI 没有桌面时这里会打印 SKIP 的原因；装了 Electron 的 Windows 上则必须真的开窗。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOKEN_HEADER } from '../host/protocol.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HOST_DIRECTORY = 'io-workbench';
const WINDOW_TITLE = 'dsh-io-workbench';
const WINDOW_TIMEOUT_MS = 45_000;
const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function skip(reason) {
  console.log(`SKIP: ${reason}`);
  process.exit(0);
}

function fail(reason, details = null) {
  console.error(`FAIL: ${reason}`);
  if (details !== null) console.error(details);
  process.exit(1);
}

if (process.platform !== 'win32') {
  skip(`只有 Windows 有可验证的 MainWindowTitle（当前平台 ${process.platform}）`);
}
if (process.env.U40_SMOKE_SKIP === '1') skip('U40_SMOKE_SKIP=1（调用方显式跳过）');
// 服务型/无交互桌面的 CI：Electron 起得来也不会有可见窗口，提前说清楚为什么跳过。
if (process.env.CI && (process.env.SESSIONNAME ?? '') === '') {
  skip('CI 环境没有交互桌面（SESSIONNAME 为空），真实窗口无法验证');
}

/** electron 可执行文件：dist 缺失时让调用方先跑 scripts/ensure-electron.mjs。 */
let electron = null;
try {
  electron = require('electron');
} catch {
  skip('electron 未安装或 dist 缺失；先运行 npm install（或 node scripts/ensure-electron.mjs）');
}
if (typeof electron !== 'string' || !existsSync(electron)) {
  skip(`electron 可执行文件不存在：${String(electron)}；先运行 node scripts/ensure-electron.mjs`);
}

const electronVersion = (() => {
  try {
    return JSON.parse(readFileSync(require.resolve('electron/package.json'), 'utf8')).version;
  } catch {
    return null;
  }
})();

function powershell(script) {
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  }).trim();
}

/** 主进程窗口标题（pid 不存在或还没窗口时为空串）。 */
function windowTitleOf(pid) {
  try {
    return powershell(`$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.MainWindowTitle } else { '' }`);
  } catch {
    return '';
  }
}

/** 临时 home：发现文件、管道名、迁移/日志目录全部隔离，不碰用户真实档案。 */
const home = mkdtempSync(join(tmpdir(), 'u40-smoke-'));
const env = {
  ...process.env,
  IO_WORKBENCH_HOME: home,
  HOME: home,
  USERPROFILE: home,
  TMPDIR: home,
  TEMP: home,
  TMP: home,
};
const child = spawn(electron, [join(ROOT, 'shell', 'main.mjs'), `--user-data-dir=${join(home, 'ud')}`], {
  cwd: ROOT,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let stderr = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
let stdout = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-8000); });

let hostPid = null;
function cleanup() {
  // 先请主机自己走 S4（壳的 P6 也走这条路），再清壳进程树。
  try {
    const directory = join(home, HOST_DIRECTORY);
    const name = readdirSync(directory).find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
    if (name !== undefined) {
      const discovery = JSON.parse(readFileSync(join(directory, name), 'utf8'));
      hostPid = discovery.pid;
      const response = spawnSync(process.execPath, ['-e', `
        const discovery = ${JSON.stringify(discovery)};
        fetch(discovery.url + '/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json', '${TOKEN_HEADER}': discovery.token },
          body: JSON.stringify({ action: 'host.shutdown', params: { reason: 'u40-smoke' }, client: { kind: 'shell' } }),
          signal: AbortSignal.timeout(5000),
        }).then(() => process.exit(0), () => process.exit(1));
      `], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
      void response;
    }
  } catch {
    // 主机可能已经退出或发现文件还没写：清理仍然只做壳进程。
  }
  try {
    if (child.exitCode === null && child.signalCode === null) {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    }
  } catch {
    // taskkill 找不到进程 = 已经退了。
  }
  // 主机是 detached 的：如果 RPC 没来得及收掉，按发现文件里的 pid 再补一次。
  if (hostPid !== null) {
    try {
      spawnSync('taskkill.exe', ['/PID', String(hostPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    } catch {
      // 已退出。
    }
  }
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Windows 上文件还可能被 Electron 占着：临时目录留给系统清理。
  }
}

let title = '';
const deadline = Date.now() + WINDOW_TIMEOUT_MS;
while (Date.now() < deadline) {
  if (child.exitCode !== null || child.signalCode !== null) {
    cleanup();
    fail(`壳进程提前退出（退出码 ${child.exitCode}，信号 ${child.signalCode}）`, `stderr:\n${stderr}\nstdout:\n${stdout}`);
  }
  title = windowTitleOf(child.pid);
  if (title === WINDOW_TITLE) break;
  await sleep(500);
}

if (title !== WINDOW_TITLE) {
  const alive = child.exitCode === null && child.signalCode === null;
  cleanup();
  fail(
    `${WINDOW_TIMEOUT_MS}ms 内没有看到标题为 ${WINDOW_TITLE} 的窗口（最后标题：${JSON.stringify(title)}；壳进程存活=${alive}）`,
    `stderr:\n${stderr}\nstdout:\n${stdout}`,
  );
}

// 证据里也记下主机 pid 与窗口归属：窗口是壳的，主机是壳拉起的另一个进程。
let discoveryPid = null;
try {
  const directory = join(home, HOST_DIRECTORY);
  const name = readdirSync(directory).find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name !== undefined) discoveryPid = JSON.parse(readFileSync(join(directory, name), 'utf8')).pid;
} catch {
  // 没有发现文件不影响窗口断言，但会让证据少一项。
}

console.log(JSON.stringify({
  status: 'PASS',
  title,
  electron: electronVersion,
  shellPid: child.pid,
  hostPid: discoveryPid,
}, null, 2));
cleanup();
process.exit(0);
