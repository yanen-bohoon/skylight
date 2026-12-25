#!/usr/bin/env node
/**
 * Local CLI for the Skylight host.
 *
 * Agent-written background scripts use this instead of opening a COM port:
 * every open/close/read/tail/write/status/flash operation is executed by the
 * standalone Skylight host (`app/main.mjs`), which owns the port.
 *
 * Endpoint discovery: the host writes one file per instance
 * (`host-<pid>-<token prefix>.json`, { v, pid, url, token, protocol, lock })
 * into `resolveHostDirectory()` (SKYLIGHT_HOME / %LOCALAPPDATA%\skylight).
 * Requests go to the host's existing action surface (`POST /rpc` with
 * `{ action, params, client }` and the `x-skylight-token` header); `tail`
 * subscribes to the host's serial-log stream (path constant lives in host/stream-paths.js).
 * Override with DSH_SERIAL_CLI_URL and DSH_SERIAL_CLI_TOKEN.
 *
 * Host missing: 既不静默失败，也不自己决定启动。默认以退出码 3 + 一条结构化 JSON
 * 告诉 Agent「需要宿主，先问 owner」；人记住过「直接开」才按偏好启动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { isProcessAlive, probeHostHealth, resolveHostDirectory } from '../app/announce.mjs';
import { migrateLauncherPrefs, resolveLauncherPrefsFile } from '../app/migrate.mjs';
import { stripAnsi } from '../host/text.js';
import {
  ACTION_NAMES,
  ENDPOINTS,
  SERIAL_LOG_STREAM_PATH,
  TOKEN_HEADER,
  TOKEN_QUERY,
} from '../host/protocol.js';

const DEFAULT_TAIL_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const MAX_TAIL_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LAUNCH_WAIT_SECONDS = 60;
const LAUNCH_POLL_MS = 100;
const HEALTH_TIMEOUT_MS = 1500;
// 宿主接受 TCP 但一直不完成 WS 升级时，`ws` 默认会一直挂着；握手超时把它变成一次普通
// 连接失败（error → host-not-running，退出码 1，与 tail 既有错误约定一致）。
const TAIL_HANDSHAKE_TIMEOUT_MS = 10_000;
const KNOWN_ACTIONS = ['status', 'open', 'close', 'read', 'write', 'ssh-open', 'ssh-write', 'ssh-exec', 'tail', 'flash'];
const USAGE = 'usage: serial-cli.mjs <status|open|close|read|write|ssh-open|ssh-write|ssh-exec|tail|flash|host status|open|remember> [--flag value]';
const SELF_PATH = fileURLToPath(import.meta.url);
// 绝对路径：Agent 的 cwd 未必是仓库根，相对路径复制出去就不可执行（评审 S7）。
const LAUNCH_COMMAND = `node "${SELF_PATH}" host open`;
// 默认拉起的宿主是 Skylight 独立主机入口，不再探测/拉起 DSH 桌面端。
const HOST_ENTRY = fileURLToPath(new URL('../app/main.mjs', import.meta.url));
const HOST_SHELL_MODE = 'auto';
// 独立主机的发现文件名（app/announce.mjs 的 discoveryFileName）：host-<pid>-<token8>.json。
const HOST_DISCOVERY_FILE = /^host-\d+-[0-9a-z]+\.json$/;
// spawnHost 能执行的东西：默认宿主入口、自定义启动器与测试替身（.mjs/.js 用当前 node 跑）。
const EXECUTABLE = /\.(exe|cmd|bat|com|mjs|js)$/i;

/**
 * `tail` must always be bounded: 0/negative/permanent streams are rejected and
 * the default lifetime is six hours, with a seven-day cap.
 *
 * @param {unknown} raw
 * @returns {number}
 */
function tailTimeout(raw) {
  if (raw === undefined) return DEFAULT_TAIL_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('--timeout must be a positive integer in milliseconds; permanent streams are not allowed');
  }
  if (value > MAX_TAIL_TIMEOUT_MS) {
    throw new Error(`--timeout must not exceed ${MAX_TAIL_TIMEOUT_MS} (7 days)`);
  }
  return value;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  // `host` 是唯一带子命令的动作；其它动作的第一个位置参数都不是子命令。
  const sub = command === 'host' && rest[0] !== undefined && !rest[0].startsWith('--') ? rest.shift() : undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = rest[index + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      index += 1;
    }
  }
  return { command, sub, flags };
}

/** 文件名是不是独立主机的发现文件（旧 `cli-*.json` 不再认）。 */
function isHostDiscoveryFileName(name) {
  return HOST_DISCOVERY_FILE.test(name);
}

/**
 * 独立主机发现目录里每个实例一份 `host-<pid>-<token 前 8 位>.json`，按「先发布的优先」排
 * （mtime 升序，同刻按文件名）。多实例时命令行因此固定连到最先启动的那个；它退出后
 * 后面那份立刻顶上，不会出现「明明还有宿主在跑却报没开」。
 */
function hostDiscoveryFiles(directory = resolveHostDirectory()) {
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch {
    return [];
  }
  return names
    .filter(isHostDiscoveryFileName)
    .map((name) => path.join(directory, name))
    .map((file) => {
      try {
        return { file, mtimeMs: fs.statSync(file).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((entry) => entry !== null)
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.file.localeCompare(right.file))
    .map((entry) => entry.file);
}

/**
 * 接头文件的候选位置。
 *
 * 独立主机的发现目录（`resolveHostDirectory()`：SKYLIGHT_HOME 或
 * `%LOCALAPPDATA%\skylight`，其它平台见 host/storage-paths.js）里每个实例一份，逐个判活。
 * 显式设了 DSH_SERIAL_CLI_DISCOVERY_FILE 就只认它（测试和高级用户要的就是「别去别处找」）。
 * 旧桥的 `cli-*.json` / 临时目录旧文件已无旧宿主可连，不再回退。
 */
function discoveryCandidates() {
  const override = process.env.DSH_SERIAL_CLI_DISCOVERY_FILE;
  if (typeof override === 'string' && override.trim() !== '') return [override];
  return hostDiscoveryFiles();
}

/** 偏好文件只记「人怎么选的」，不含任何 token/url；测试用 DSH_SERIAL_LAUNCHER_PREFS 重定向。 */
function prefsFile() {
  const override = process.env.DSH_SERIAL_LAUNCHER_PREFS;
  if (typeof override === 'string' && override.trim() !== '') return override;
  return resolveLauncherPrefsFile({ env: process.env });
}

/** 读取偏好前先跑同一份迁移（旧 `dsh-serial-log/launcher.json` → `skylight-cli/launcher.json`）；失败只告警。 */
let launcherPrefsMigration = null;
function migrateLauncherPrefsOnce() {
  const override = process.env.DSH_SERIAL_LAUNCHER_PREFS;
  if (typeof override === 'string' && override.trim() !== '') return Promise.resolve(null);
  if (launcherPrefsMigration === null) {
    launcherPrefsMigration = migrateLauncherPrefs({
      env: process.env,
      warn: (message) => {
        try {
          process.stderr.write(`${message}\n`);
        } catch {
          // 写 stderr 失败也不能阻断 CLI。
        }
      },
    }).catch(() => null);
  }
  return launcherPrefsMigration;
}

function readPrefs() {
  try {
    const parsed = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 读单个接头文件。stat → 读 → stat 两次要一致：中途被改写时拿到的内容和 mtime
 * 会对不上，宁可不认，也别把「旧 pid + 新时间戳」这种组合当成新写的文件。
 *
 * 独立主机写 `{ v:1, pid, url, token, protocol, lock }`；显式覆盖的旧式最小文件
 * （缺 `v`）也接受，但 `url`/`token` 缺一不可。
 */
function readDiscoveryFile(file) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const before = fs.statSync(file).mtimeMs;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const after = fs.statSync(file).mtimeMs;
      if (before !== after) continue;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      if (parsed.v !== undefined && parsed.v !== 1) return null;
      if (typeof parsed.url !== 'string' || parsed.url === '') return null;
      if (typeof parsed.token !== 'string' || parsed.token === '') return null;
      if (parsed.pid !== undefined && !Number.isInteger(parsed.pid)) return null;
      return {
        file,
        url: parsed.url,
        token: parsed.token,
        pid: parsed.pid,
        protocol: parsed.protocol,
        mtimeMs: after,
      };
    } catch {
      return null;
    }
  }
  return null;
}

/** 候选位置上所有能解析的接头文件，按候选顺序。 */
function readDiscoveries() {
  const found = [];
  for (const file of discoveryCandidates()) {
    const parsed = readDiscoveryFile(file);
    if (parsed !== null) found.push(parsed);
  }
  return found;
}

/** 宿主的 /health 免 token：三态（alive / dead / unknown，见 probeHostHealth）。 */
async function healthPid(file) {
  return probeHostHealth(file.url, { timeoutMs: HEALTH_TIMEOUT_MS });
}

/**
 * 判活的唯一入口。
 *
 * - `alive`：端点应了，pid 以它为准（文件里的 pid 可能过期，但那个 url 上确实有宿主
 *   在应答——判「没开」会引导去启动第二个实例，比误判「在跑」危险）。
 * - `dead`：确认那个端点**不是我们的宿主**（HTTP 答了，但不是 /health 的 JSON），或者
 *   确实没有人在听（连接被拒、主机/名字不可达、URL 本身非法）。这里**不**退回「pid
 *   活着就算活」：残留文件里的 pid 被无关进程复用时，那会让命令行永久报「在跑」、
 *   `host open` 永不启动（评审 S1 实测）。
 * - `unknown`：问了没回（超时）。拿不到证据时才回退「进程还活着吗」这条旁证——只回退
 *   超时这一类。否则宿主越忙（事件循环被卡 >1.5 秒）越容易被判没开，每跑一次 `host
 *   open` 就再开一个窗口（评审 B3 实测的发射循环）。
 *
 * `unknown` + pid 也不在 = 死文件；`unknown` + pid 活着 = 按活着处理（保守方向）。
 */
async function resolveHost(file, { health = healthPid } = {}) {
  const probe = await health(file);
  if (probe.state === 'dead') return null;
  if (probe.state === 'alive') {
    return Number.isInteger(probe.pid) ? { ...file, pid: probe.pid } : file;
  }
  return isProcessAlive(file.pid) ? file : null;
}

/**
 * 逐个候选判活，第一个活着的胜出。
 *
 * 某个候选里只剩一份死文件时不能整体判「没开」——必须继续试下一个候选：目录里残留
 * 一份旧文件、活宿主另有一份时，曾经会误报「没开」，进而让 Agent 去启动第二个宿主。
 */
async function findLiveHost(options) {
  for (const file of readDiscoveries()) {
    const host = await resolveHost(file, options);
    if (host !== null) return host;
  }
  return null;
}

async function liveHost(options) {
  if (process.env.DSH_SERIAL_CLI_URL) {
    return { url: process.env.DSH_SERIAL_CLI_URL, token: process.env.DSH_SERIAL_CLI_TOKEN ?? '' };
  }
  return findLiveHost(options);
}

function hostInfo(host) {
  const info = { running: true, url: host.url };
  if (host.pid !== undefined) info.pid = host.pid;
  return info;
}

function hostNotRunning(action) {
  return {
    ok: false,
    error: 'host-not-running',
    action,
    // 规矩得跟着产物走：AGENTS.md 不入库，这段文案是 Agent 一定拿得到的载体。
    prompt: `Agent 想用 Skylight（${action}），但宿主没在运行。请先把这件事告诉 owner 并等他同意，同意后才执行 ${LAUNCH_COMMAND}；不要自己决定启动。`,
    canLaunch: ['host'],
    launchCommand: LAUNCH_COMMAND,
  };
}

/**
 * 启动宿主时把被重定向的 TEMP/TMP 还原成用户真实的临时目录。
 *
 * 只对 Windows 这么做：会话私有的 TEMP 不该漏给宿主，而 Windows 的稳定位置是
 * `%LOCALAPPDATA%\Temp`。其它平台保持平台原生的 `os.tmpdir()`（WSL 常见注入的
 * `LOCALAPPDATA` 是 Windows 路径，拿它在 POSIX 下拼临时目录会造出不存在的路径）。
 */
function launcherEnv({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const local = typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== ''
    ? env.LOCALAPPDATA.trim()
    : null;
  const stable = platform === 'win32'
    ? path.join(local ?? path.join(home, 'AppData', 'Local'), 'Temp')
    : os.tmpdir();
  return { ...env, TEMP: stable, TMP: stable };
}

// 旧版桌面端（已退役）的可执行：迁移前记住的 `appPath` 可能还指着它。
const RETIRED_DESKTOP_LAUNCHER = /deepseek harness|dsh-pane/i;

/**
 * 解析要启动的宿主：显式替身 → 记住的路径 → DSH_SERIAL_APP_PATH → 默认 Skylight 独立主机入口。
 * 不再探测 DSH 桌面端的注册表/开始菜单——那会拉起或触碰已退役的桌面端。
 *
 * 旧偏好里的 DSH 桌面可执行（`DeepSeek Harness.exe` / 路径含 `dsh-pane`）也一并忽略：
 * 它是迁移前记住的，不是独立主机入口，拉起它只会再起一份旧桌面。显式 `DSH_SERIAL_APP_PATH`
 * 仍按用户这一次给的值走，不套用「旧偏好」规则（`DSH_SERIAL_CLI_LAUNCHER` 同理）。
 */
function resolveLauncher({
  env = process.env,
  prefs = readPrefs(),
  exists = fs.existsSync,
  hostEntry = HOST_ENTRY,
} = {}) {
  const stub = env.DSH_SERIAL_CLI_LAUNCHER;
  if (typeof stub === 'string' && stub.trim() !== '') {
    return exists(stub) ? { path: stub } : { tried: [stub] };
  }
  const tried = [];
  const explicit = [];
  if (typeof prefs?.appPath === 'string' && prefs.appPath.trim() !== '') {
    if (RETIRED_DESKTOP_LAUNCHER.test(prefs.appPath)) tried.push(prefs.appPath);
    else explicit.push(prefs.appPath);
  }
  if (typeof env.DSH_SERIAL_APP_PATH === 'string' && env.DSH_SERIAL_APP_PATH.trim() !== '') {
    explicit.push(env.DSH_SERIAL_APP_PATH);
  }
  for (const candidate of explicit) {
    tried.push(candidate);
    if (exists(candidate)) return { path: candidate };
  }
  tried.push(hostEntry);
  return exists(hostEntry) ? { path: hostEntry } : { tried };
}

function launcherPath() {
  return resolveLauncher();
}

/**
 * 构造启动宿主的命令（单测只验构造，不真拉起）。
 *
 * 默认入口 `app/main.mjs` 用当前 Node 以 `--shell=auto` 启动（与 stdio 代理一致，
 * 主机 ready 后按需拉起壳）；自定义启动器 `.mjs/.js` 用当前 Node，`.cmd/.bat` 走 shell，
 * 其它可执行文件直接执行。
 */
function hostLaunchSpec(executable = HOST_ENTRY, {
  env = process.env,
  node = process.execPath,
  shellMode = HOST_SHELL_MODE,
} = {}) {
  const extension = path.extname(executable).toLowerCase();
  const byNode = extension === '.mjs' || extension === '.js';
  const isHostEntry = path.resolve(executable) === path.resolve(HOST_ENTRY);
  const args = byNode ? [executable] : [];
  if (byNode && isHostEntry) args.push(`--shell=${shellMode}`);
  return {
    command: byNode ? node : executable,
    args,
    cwd: isHostEntry ? path.dirname(executable) : undefined,
    shell: extension === '.cmd' || extension === '.bat',
    env: launcherEnv({ env }),
  };
}

/** 按 hostLaunchSpec 拉起宿主进程。 */
function spawnHost(executable) {
  const spec = hostLaunchSpec(executable);
  const child = spawn(spec.command, spec.args, {
    env: spec.env,
    detached: true,
    stdio: 'ignore',
    shell: spec.shell,
    windowsHide: true,
    ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
  });
  // 启动失败时 spawn 只在事件里报错；吞掉不是静默成功——等不到活着的接头文件就是 timeout。
  child.on('error', () => {});
  child.unref();
  return child;
}

/** 和启动前**每一份**快照都不同（路径、pid、url、mtime 全看），才算这一次启动写出来的。 */
function isNewDiscovery(current, before) {
  return before.every((old) => current.file !== old.file
    || current.pid !== old.pid
    || current.url !== old.url
    || current.mtimeMs !== old.mtimeMs);
}

/** 只认这一次启动写出的、并且确实活着的接头文件：旧文件永远不算成功。 */
async function waitForNewHost(before, seconds, { read = readDiscoveries, resolve = resolveHost } = {}) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    // 新宿主可能写在别的候选位置上，所以逐个看。
    for (const current of read()) {
      if (!isNewDiscovery(current, before)) continue;
      // 用判活后的结果（/health 的 pid 才是真的），不是文件里写的那份。
      const host = await resolve(current);
      if (host !== null) return host;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, LAUNCH_POLL_MS));
  }
}

async function launchAndWait(seconds) {
  const before = readDiscoveries();
  const launcher = launcherPath();
  if (launcher.path === undefined) {
    return { failure: { ok: false, error: 'host-launch-failed', reason: 'not-found', tried: launcher.tried } };
  }
  spawnHost(launcher.path);
  const host = await waitForNewHost(before, seconds);
  if (host === null) {
    return { failure: { ok: false, error: 'host-launch-failed', reason: 'timeout', tried: [launcher.path] } };
  }
  return { host };
}

function waitSeconds(flags) {
  if (flags.wait === undefined) return DEFAULT_LAUNCH_WAIT_SECONDS;
  const value = Number(flags.wait);
  if (!Number.isFinite(value) || value < 0) throw new Error('--wait must be a non-negative number of seconds');
  return value;
}

function rememberHost(flags) {
  if (flags.ask !== undefined && flags.ask !== 'always') {
    console.error('--ask only supports always');
    return 64;
  }
  if (flags.ask === 'always' && flags.yes === true) {
    console.error('--ask always 和 --yes 是反的：一次只能选「每次问」或「直接启动」');
    return 64;
  }
  let located;
  if (typeof flags.path === 'string' && flags.path !== '') {
    // 记错一条路径就是把后面所有动作永久变成 4（评审 S1），所以先验证再落盘。
    if (!fs.existsSync(flags.path)) {
      console.error(`--path does not exist: ${flags.path}`);
      return 64;
    }
    if (!EXECUTABLE.test(flags.path)) {
      console.error(`--path is not an executable this CLI can launch (.exe/.cmd/.bat/.mjs/.js): ${flags.path}`);
      return 64;
    }
    located = { path: flags.path };
  } else {
    located = launcherPath();
    if (located.path === undefined) {
      console.log(JSON.stringify({ ok: false, error: 'host-launch-failed', reason: 'not-found', tried: located.tried }));
      return 4;
    }
  }
  // 静默自动启动是「人明确说过以后不用问」才配有的权限：必须显式 --yes（评审 S8）。
  const silent = flags.yes === true;
  const preference = {
    // 宿主已经不是桌面端了：别再把它记成 `app:'desktop'`（旧偏好文件里的 'desktop' 仍能读）。
    app: 'host',
    appPath: located.path,
    askBeforeLaunch: !silent,
    rememberedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
  fs.writeFileSync(prefsFile(), `${JSON.stringify(preference, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    ok: true,
    remember: { app: preference.app, appPath: preference.appPath, askBeforeLaunch: preference.askBeforeLaunch },
  }));
  console.error(silent
    ? `已记住：以后宿主没在运行时会直接静默启动 ${preference.appPath}，不再询问任何人。`
    : '只记住了路径：以后宿主没在运行时仍然会先问。要让以后直接静默启动，加 --yes（owner 明确说过「以后不用问」时才许带）。');
  return 0;
}

async function hostCommand(sub, flags) {
  if (flags.app !== undefined && flags.app !== 'desktop') {
    // 网页端不在本卡范围：只认桌面端，别让人以为还有别的选项。
    console.error('--app only supports desktop');
    return 64;
  }
  if (sub === 'status') {
    const host = await liveHost();
    console.log(JSON.stringify({ ok: true, host: host === null ? { running: false } : hostInfo(host) }));
    return 0;
  }
  if (sub === 'open') {
    const current = await liveHost();
    if (current !== null) {
      console.log(JSON.stringify({ ok: true, already: true, host: hostInfo(current) }));
      return 0;
    }
    const { host, failure } = await launchAndWait(waitSeconds(flags));
    if (failure !== undefined) {
      console.log(JSON.stringify(failure));
      return 4;
    }
    console.log(JSON.stringify({ ok: true, launched: true, host: hostInfo(host) }));
    return 0;
  }
  if (sub === 'remember') return rememberHost(flags);
  console.error('usage: serial-cli.mjs host <status|open|remember> [--app desktop] [--wait seconds] [--path exe] [--yes] [--ask always]');
  return 64;
}

/** 宿主没在跑：按记住的选择直接启动，否则退出码 3 让 Agent 去问人。 */
async function ensureHost(action) {
  const prefs = readPrefs();
  if (prefs?.askBeforeLaunch !== false) {
    console.log(JSON.stringify(hostNotRunning(action)));
    return { code: 3 };
  }
  const { host, failure } = await launchAndWait(DEFAULT_LAUNCH_WAIT_SECONDS);
  if (failure !== undefined) {
    console.log(JSON.stringify(failure));
    return { code: 4 };
  }
  // 直接启动是记过的选择，但每次都要说清楚，别让它变成静默行为（stdout 留给 JSON）。
  console.error(`[host] 宿主没在运行，已按记住的选择启动独立主机（${host.url}），继续执行 ${action}。`);
  return { endpoint: host };
}

/** 独立主机 `/rpc` 的请求信封（§4.1）：`{ action, params, client }`，client.kind 只作分类。 */
function buildRpcEnvelope(action, params, { pid = process.pid } = {}) {
  return { action, params: params === undefined ? {} : params, client: { kind: 'cli', pid } };
}

/** 一次动作调用：带 `x-skylight-token` 头打 `POST /rpc`。 */
async function rpcCall(endpoint, action, params, { fetchImpl = fetch, pid = process.pid } = {}) {
  const response = await fetchImpl(`${endpoint.url}${ENDPOINTS.RPC}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [TOKEN_HEADER]: endpoint.token,
    },
    body: JSON.stringify(buildRpcEnvelope(action, params, { pid })),
  });
  const body = await response.json();
  return { status: response.status, body };
}

const numberFlag = (value) => (value === undefined ? undefined : Number(value));

/** `--limit` 的旧口径：正整数，缺省 200，上限 5000。 */
function readLimit(raw) {
  const value = Number(raw);
  return raw !== undefined && Number.isInteger(value) && value > 0 ? Math.min(value, 5000) : 200;
}

/**
 * CLI 命令 → 主机动作面请求（纯函数，单测直接验形状）。
 *
 * 旧桥的扁平 payload 不再使用：`open` 的 `portPath` 映射成 `serial.open` 的 `path`，
 * `close` 走 `sessions.close`，`ssh-*` 走对应的 `ssh.*`；`read` 用 `serial.snapshot`
 * 取尾部窗口，保持旧 CLI 的 0 起缓冲游标口径。
 */
function buildActionRequest(command, flags = {}) {
  switch (command) {
    case 'status':
      return { action: ACTION_NAMES.HOST[0], params: {} };
    case 'open':
      return {
        action: ACTION_NAMES.SERIAL[0],
        params: {
          path: flags.port,
          baudRate: numberFlag(flags.baud),
          // 不传就是 undefined：动作面按「没指定」处理，8-N-1 的既有默认行为不变。
          dataBits: numberFlag(flags['data-bits']),
          stopBits: numberFlag(flags['stop-bits']),
          parity: flags.parity,
          stableId: flags['stable-id'],
          ...(typeof flags['project-key'] === 'string' && flags['project-key'] !== ''
            ? { projectKey: flags['project-key'] }
            : {}),
        },
      };
    case 'ssh-open':
      return {
        action: ACTION_NAMES.SSH[0],
        params: {
          host: flags.host,
          user: flags.user,
          port: numberFlag(flags.port),
          identityFile: flags['identity-file'],
          password: flags.password,
          profileId: flags.profile,
          ...(typeof flags['project-key'] === 'string' && flags['project-key'] !== ''
            ? { projectKey: flags['project-key'] }
            : {}),
        },
      };
    case 'close':
      return { action: ACTION_NAMES.SESSIONS[4], params: { devSessionId: flags.session } };
    case 'read':
      return {
        action: ACTION_NAMES.SERIAL[3],
        params: { devSessionId: flags.session, maxLines: readLimit(flags.limit) },
      };
    case 'write':
      return {
        action: ACTION_NAMES.SERIAL[1],
        params: { devSessionId: flags.session, data: flags.data },
      };
    case 'ssh-write':
      return {
        action: ACTION_NAMES.SSH[1],
        params: { devSessionId: flags.session, data: flags.data },
      };
    case 'ssh-exec':
      return {
        action: ACTION_NAMES.SSH[2],
        params: {
          devSessionId: flags.session,
          command: typeof flags.command === 'string' ? flags.command.trim() : flags.command,
          timeoutMs: numberFlag(flags.timeout),
        },
      };
    case 'flash': {
      let args = {};
      if (typeof flags.json === 'string') args = JSON.parse(flags.json);
      return { action: ACTION_NAMES.SERIAL[4], params: args };
    }
    default:
      return null;
  }
}

/** ssh-exec 的旧参数约束（单行、≤8000 字符、正整数超时）在 CLI 侧先判，错误码沿用主机校验码。 */
const SSH_EXEC_MAX_CHARS = 8000;
const SSH_EXEC_MAX_TIMEOUT_MS = 10 * 60 * 1000;
function sshExecProblem(flags) {
  const sessionId = typeof flags.session === 'string' ? flags.session.trim() : '';
  if (sessionId === '') return 'ssh-exec requires a sessionId';
  const command = typeof flags.command === 'string' ? flags.command.trim() : '';
  if (command === '') return 'ssh-exec requires a non-empty command';
  if (command.length > SSH_EXEC_MAX_CHARS) {
    return `ssh-exec command must be at most ${SSH_EXEC_MAX_CHARS} characters`;
  }
  if (/[\r\n]/.test(command)) {
    return 'ssh-exec command must be a single line; use ssh-write for interactive input';
  }
  if (flags.timeout !== undefined) {
    const timeout = Number(flags.timeout);
    if (!Number.isInteger(timeout) || timeout <= 0) {
      return '--timeout must be a positive integer in milliseconds';
    }
    if (timeout > SSH_EXEC_MAX_TIMEOUT_MS) return `--timeout must not exceed ${SSH_EXEC_MAX_TIMEOUT_MS}ms`;
  }
  return null;
}

/** 旧 CLI `read` 的窗口/游标口径：0 起缓冲下标、尾部窗口、越界重新定基。 */
function buildReadResult({ sessionId, lines, bufferTotal, limit, cursor }) {
  const total = Number.isInteger(bufferTotal) && bufferTotal >= 0
    ? Math.max(bufferTotal, lines.length)
    : lines.length;
  const linesStart = Math.max(0, total - lines.length);
  const windowStart = Math.max(0, total - limit);
  const asked = Number.isInteger(cursor) && cursor >= 0 && cursor <= total ? cursor : windowStart;
  const from = Math.max(asked, windowStart);
  const window = lines.slice(Math.max(0, from - linesStart));
  const dropped = Math.max(0, windowStart - asked);
  return {
    ok: true,
    action: 'read',
    sessionId,
    totalLines: total,
    cursor: from,
    nextCursor: from + window.length,
    ...(dropped > 0 ? { dropped } : {}),
    lines: window,
  };
}

/** 一行/多行匹配器：旧 `tail --mode regex|substring` 口径。 */
function tailMatcher({ pattern = '', mode = 'substring' } = {}) {
  if (mode === 'regex') {
    const regex = new RegExp(pattern, 'u');
    return (line) => regex.test(typeof line?.text === 'string' ? line.text : String(line?.text ?? ''));
  }
  return (line) => (typeof line?.text === 'string' ? line.text : String(line?.text ?? '')).includes(pattern);
}

/** 串口日志流帧解析：只有 `data` 帧是新行；`snapshot` 是订阅时的旧缓冲，不参与 tail 匹配。 */
function matchedLinesInFrame(frame, matcher) {
  if (frame === null || typeof frame !== 'object' || frame.type !== 'data' || !Array.isArray(frame.lines)) {
    return [];
  }
  return frame.lines.filter((line) => matcher(line));
}

/**
 * `tail`：订阅独立主机的串口日志流（WS，`?token=` 鉴权；路径常量见 host/stream-paths.js），按旧 CLI 语义输出匹配行。
 * 命中 `--max` 行立即关流返回 0；超时无命中返回 2；流/鉴权/会话错误返回 1。
 */
async function tail(endpoint, flags, { WebSocketImpl = WebSocket, print = (line) => console.log(line) } = {}) {
  const sessionId = typeof flags.session === 'string' ? flags.session : '';
  const pattern = typeof flags.pattern === 'string' ? flags.pattern : '';
  if (sessionId === '' || pattern === '') {
    print(JSON.stringify({
      ok: false,
      error: { code: 'session/validation-failed', message: 'tail requires --session and --pattern' },
    }));
    return 1;
  }
  let matcher;
  try {
    matcher = tailMatcher({ pattern, mode: flags.mode === 'regex' ? 'regex' : 'substring' });
  } catch (error) {
    print(JSON.stringify({
      ok: false,
      error: { code: 'session/validation-failed', message: `invalid regex: ${error.message}` },
    }));
    return 1;
  }
  const timeoutMs = tailTimeout(flags.timeout);
  const rawMax = flags.max === undefined ? 1 : Number(flags.max);
  const maxMatches = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : 1;
  const url = new URL(`${endpoint.url.replace(/\/$/, '')}${SERIAL_LOG_STREAM_PATH}`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('devSessionId', sessionId);
  url.searchParams.set(TOKEN_QUERY, endpoint.token);

  return await new Promise((resolve) => {
    let matched = 0;
    let timedOut = false;
    let settled = false;
    let timer = null;
    let ws;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      let done = false;
      const complete = () => {
        if (done) return;
        done = true;
        resolve(code);
      };
      try {
        ws?.once?.('close', complete);
        ws?.close?.();
      } catch {
        complete();
      }
      // 对端不回 close 帧时兜底强关，绝不把命令行挂住。
      const force = setTimeout(() => {
        try {
          ws?.terminate?.();
        } catch {
          // 已经关了。
        }
        complete();
      }, 500);
      force.unref?.();
      if (ws === undefined || ws.readyState === 2 || ws.readyState === 3) complete();
    };
    try {
      ws = new WebSocketImpl(url.toString(), { handshakeTimeout: TAIL_HANDSHAKE_TIMEOUT_MS });
    } catch (error) {
      print(JSON.stringify({
        ok: false,
        error: { code: 'host-not-running', message: error instanceof Error ? error.message : String(error) },
      }));
      resolve(1);
      return;
    }
    ws.on('open', () => {
      timer = setTimeout(() => {
        timedOut = true;
        finish(matched > 0 ? 0 : 2);
      }, timeoutMs);
      timer.unref?.();
    });
    ws.on('message', (data) => {
      if (settled) return;
      let frame;
      try {
        const text = typeof data === 'string'
          ? data
          : (Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
        frame = JSON.parse(text);
      } catch {
        return;
      }
      for (const line of matchedLinesInFrame(frame, matcher)) {
        matched += 1;
        print(stripAnsi(typeof line?.text === 'string' ? line.text : JSON.stringify(line)));
        if (matched >= maxMatches) {
          finish(0);
          return;
        }
      }
    });
    ws.on('unexpected-response', (_request, response) => {
      if (settled) return;
      const status = response?.statusCode;
      try {
        response?.resume?.();
      } catch {
        // 对端可能已经断了。
      }
      print(JSON.stringify({
        ok: false,
        error: status === 401
          ? { code: 'host/unauthorized', message: 'token is missing, unknown, or revoked' }
          : { code: 'host/internal', message: `stream upgrade failed (HTTP ${status})` },
      }));
      finish(1);
    });
    ws.on('error', (error) => {
      if (settled) return;
      print(JSON.stringify({
        ok: false,
        error: {
          code: 'host-not-running',
          message: error instanceof Error ? error.message : String(error),
        },
      }));
      finish(1);
    });
    ws.on('close', (code) => {
      if (settled) return;
      if (code === 1008) {
        print(JSON.stringify({
          ok: false,
          error: { code: 'session/not-found', message: `no serial session ${sessionId}` },
        }));
        finish(1);
        return;
      }
      if (matched > 0) finish(0);
      else if (timedOut) finish(2);
      else finish(1);
    });
  });
}

async function main() {
  await migrateLauncherPrefsOnce();
  const { command, sub, flags } = parseArgs(process.argv.slice(2));
  if (command === 'host') return hostCommand(sub, flags);
  // 拼错的命令不许被「宿主没开」掩盖成 3：那会让 Agent 去问 owner 要不要开宿主（评审 S4）。
  if (!KNOWN_ACTIONS.includes(command)) {
    console.error(USAGE);
    return 64;
  }

  let endpoint = await liveHost();
  if (endpoint === null) {
    const ensured = await ensureHost(command);
    if (ensured.code !== undefined) return ensured.code;
    endpoint = ensured.endpoint;
  }

  if (command === 'tail') return tail(endpoint, flags);
  if (command === 'ssh-exec') {
    const problem = sshExecProblem(flags);
    if (problem !== null) {
      console.log(JSON.stringify({ ok: false, error: { code: 'session/validation-failed', message: problem } }));
      return 1;
    }
  }

  const request = buildActionRequest(command, flags);
  if (request === null) {
    console.error(USAGE);
    return 64;
  }
  const { body } = await rpcCall(endpoint, request.action, request.params);

  if (command === 'status') {
    if (body.ok === true && body.value !== null && typeof body.value === 'object') {
      const out = {
        ok: true,
        action: 'status',
        sessions: Array.isArray(body.value.sessions) ? body.value.sessions : [],
      };
      if (typeof flags['dsh-session'] === 'string' && flags['dsh-session'] !== '') {
        // 独立主机没有 DSH 会话库：保留旧字段形状，项目由主机的全局作用域给出。
        out.dshSessionId = flags['dsh-session'];
        out.projectKey = null;
      }
      console.log(JSON.stringify(out));
      return 0;
    }
    console.log(JSON.stringify(body));
    return body.ok === true ? 0 : 1;
  }
  if (command === 'read') {
    if (body.ok !== true || body.value === null || typeof body.value !== 'object') {
      console.log(JSON.stringify(body));
      return body.ok === true ? 0 : 1;
    }
    const rawLines = Array.isArray(body.value.lines) ? body.value.lines : [];
    const lines = rawLines.map((line) => (
      line !== null && typeof line === 'object' && typeof line.text === 'string'
        ? { ...line, text: stripAnsi(line.text) }
        : line
    ));
    const stats = body.value.stats !== null && typeof body.value.stats === 'object' ? body.value.stats : {};
    const cursor = flags.cursor === undefined ? undefined : Number(flags.cursor);
    console.log(JSON.stringify(buildReadResult({
      sessionId: flags.session,
      lines,
      bufferTotal: stats.currentBufferLines,
      limit: readLimit(flags.limit),
      cursor,
    })));
    return 0;
  }
  if (command === 'open' || command === 'ssh-open') {
    if (body.ok === true && body.value !== null && typeof body.value === 'object') {
      console.log(JSON.stringify({ ok: true, action: command, session: body.value.session }));
      return 0;
    }
    console.log(JSON.stringify(body));
    return body.ok === true ? 0 : 1;
  }
  if (command === 'close') {
    if (body.ok === true && body.value !== null && typeof body.value === 'object') {
      console.log(JSON.stringify({
        ok: true,
        action: 'close',
        sessionId: body.value.sessionId ?? flags.session,
        closed: body.value.closed === true,
      }));
      return 0;
    }
    console.log(JSON.stringify(body));
    return body.ok === true ? 0 : 1;
  }
  if (command === 'write' || command === 'ssh-write') {
    if (body.ok === true && body.value !== null && typeof body.value === 'object') {
      console.log(JSON.stringify({
        ok: true,
        action: command,
        sessionId: body.value.sessionId ?? flags.session,
        bytesWritten: body.value.bytesWritten,
      }));
      return 0;
    }
    console.log(JSON.stringify(body));
    return body.ok === true ? 0 : 1;
  }
  if (command === 'ssh-exec') {
    if (body.ok === true && body.value !== null && typeof body.value === 'object') {
      const value = body.value;
      console.log(JSON.stringify({
        ok: true,
        action: 'ssh-exec',
        sessionId: flags.session,
        ...value,
        // 旧 CLI 字段：主机侧以 exitCodeKnown（且屏幕未被截断）作为输出完整可确认的判据。
        stdoutComplete: value.exitCodeKnown === true && value.screen?.truncated !== true,
      }));
      return 0;
    }
    console.log(JSON.stringify(body));
    return body.ok === true ? 0 : 1;
  }
  if (command === 'flash') {
    const result = body;
    const out = { ok: body.ok === true, action: 'flash', result };
    console.log(JSON.stringify(out));
    return out.ok ? 0 : 1;
  }
  console.error(USAGE);
  return 64;
}

const isDirectRun = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  // 不能 process.exit()：宿主判活要先打一次 /health，动作再打一次 /rpc，两条 fetch 之后
  // 强退会在 Windows/Node 24 上触发 libuv 断言（uv async handle closing），退出码变成
  // 0xC0000409 这种东西。设 exitCode 让事件循环自然收尾，实测 200ms 内正常退出。
  main().then((code) => {
    process.exitCode = code;
  }, (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

export {
  tailTimeout,
  resolveHost,
  findLiveHost,
  discoveryCandidates,
  hostDiscoveryFiles,
  isHostDiscoveryFileName,
  readDiscoveryFile,
  readDiscoveries,
  launcherEnv,
  resolveLauncher,
  hostLaunchSpec,
  isNewDiscovery,
  waitForNewHost,
  hostNotRunning,
  LAUNCH_COMMAND,
  HOST_ENTRY,
  buildRpcEnvelope,
  rpcCall,
  buildActionRequest,
  buildReadResult,
  tailMatcher,
  matchedLinesInFrame,
  tail,
};
