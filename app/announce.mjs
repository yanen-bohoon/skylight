import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { join } from 'node:path';
import { writeFileAtomically } from '../host/ssh-storage.js';

/**
 * 发现、存活与原子写——四个纯函数按契约 §8.1 从旧的串口 CLI 桥**原样搬来**，
 * 逻辑一个字没改（`isProcessAlive` / `probeHostHealth` 及其私有判据、`resolveStableDiscoveryDirectory`
 * 的路径口径）。那座桥已随旧扁平 RPC 一起删除（item 86），新代码一律从这里 import。
 *
 * 另外补上契约 §4.1 / §3.7 的路径与线索文件：管道名、`host.lock.json`、发现文件。
 * 它们只是拼字符串与读写一份 JSON，不含任何"谁活着"的判断——那种判断只有一处。
 */

export { writeFileAtomically };

// ---------------------------------------------------------------- 逐字搬运开始

/**
 * 接头文件的固定目录：与临时目录策略无关。
 *
 * 工人的 TEMP 被沙箱重定向到会话私有目录，宿主如果按 os.tmpdir() 写，两边看到的
 * 就不是同一份文件——「宿主明明开着，工人报没开」。所以宿主写用户目录、命令行优先
 * 读它。Windows 用 %LOCALAPPDATA%；其它平台是「先找标准目录 $XDG_RUNTIME_DIR、
 * 找不到再退化 ~/.local/state」这一类做法（与 `host/storage-paths.js` 的存储根
 * 是两个落点，别混）。
 */
export function resolveStableDiscoveryDirectory({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  if (platform === 'win32') {
    const configured = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    const base = configured !== '' ? configured : path.join(home, 'AppData', 'Local');
    return path.join(base, 'skylight-cli');
  }
  const runtime = typeof env.XDG_RUNTIME_DIR === 'string' ? env.XDG_RUNTIME_DIR.trim() : '';
  const base = runtime !== '' ? runtime : path.join(home, '.local', 'state');
  return path.join(base, 'skylight-cli');
}

/**
 * 进程还在吗。EPERM 表示「存在但没权限打开」，和命令行同一个口径：只有 ESRCH 才是
 * 真的不存在。命令行侧只把 /health 当判据，这里仍需要它——先花几微秒排除已死的 pid，
 * 再决定要不要去打 /health。
 */
export function isProcessAlive(pid, kill = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/**
 * 宿主的 /health 免 token。三态，因为「没回」和「没人」是两件事：
 *
 * - `alive`：端点应了，且回了 `{ok:true, pid}`——它说 pid 是谁，就是谁在服务。
 * - `dead`：**确认那个人不是我们的宿主**，或者**确实没有端点在听**：HTTP 答了但不是
 *   我们的 /health（非 2xx、body 不是 JSON、形状不对），或者连接被拒（`ECONNREFUSED`）、
 *   主机/网络不可达、名字解析不到、URL 本身非法。残留文件里的 pid 被无关进程复用
 *   时走的就是这一类。
 * - `unknown`：问了没回（超时/中止），或者认不出来的错误。拿不到证据，既不能证明
 *   活着也不能证明死了。
 *
 * 认不出来的错误也归 `unknown`：宁可多问一次（命令行回退到 pid 存活这条旁证），
 * 也不要因为一次意外错误就断定宿主没开、再开一个窗口。
 */
export async function probeHostHealth(url, { timeoutMs = DISCOVERY_HEALTH_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return probeFailure(error);
  }
  // 端口答了就说明「有人在那里」，下面的判断都是确定事实：答的不是我们的 /health
  // （旧端口被别的服务占了、或者复用了）——那不是我们的宿主，判死。
  if (!response.ok) return { state: 'dead' };
  let body;
  try {
    body = await response.json();
  } catch (error) {
    // 读到一半超时仍然只是「拿不到证据」；解析失败才是「答的不是我们的 /health」。
    return isProbeTimeout(error) ? { state: 'unknown' } : { state: 'dead' };
  }
  return body?.ok === true && Number.isInteger(body.pid)
    ? { state: 'alive', pid: body.pid }
    : { state: 'dead' };
}

// ---------------------------------------------------------------- 逐字搬运结束

/** 与命令行同一个超时口径：判「别人还活着」不能比命令行更急。 */
const DISCOVERY_HEALTH_TIMEOUT_MS = 1500;

/**
 * 这几类失败说明「问过了，确实没有人」；其余（含超时）都是「拿不到证据」。
 *
 * 清单里保留的是各平台/各层实际会出现的确定性失败：`ECONNREFUSED`（没人听）、
 * `EHOSTUNREACH`/`ENETUNREACH`/`ENOTFOUND`（连不上/解析不到）、`ERR_INVALID_URL`
 * （`http://%` 这种真的非法 URL）、`ECONNRESET`/`ECONNABORTED`（其它层抛出的重置）。
 * 注意两个别照抄：① 对端接了就砍连接，undici 抛的是 `UND_ERR_SOCKET`，**不在**名单里
 * → 归 unknown；② 空 host 的 `http://` 抛的是 `TimeoutError` → 也是 unknown。
 */
const DEAD_PROBE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EADDRNOTAVAIL',
  'ERR_INVALID_URL',
]);

/** 超时/中止：问了没回，不代表没人。 */
function isProbeTimeout(error) {
  const name = typeof error?.name === 'string' ? error.name : '';
  return name === 'TimeoutError' || name === 'AbortError';
}

function probeFailure(error) {
  if (isProbeTimeout(error)) return { state: 'unknown' };
  const code = error?.cause?.code ?? error?.code;
  if (typeof code === 'string' && DEAD_PROBE_CODES.has(code)) return { state: 'dead' };
  // fetch 对「不允许连接的端口」只给 message，没有 code。
  if (error?.cause?.message === 'bad port') return { state: 'dead' };
  return { state: 'unknown' };
}

/**
 * 安装目录里那份运行时数据（§3.7 `%LOCALAPPDATA%\skylight\`）。
 *
 * 与 CLI 接头目录（`skylight-cli`）是两个落点：那份是过渡期的兼容副本，新主机
 * 只认这里。测试一律传 `directory`，绝不往真实用户目录里写。
 *
 * 路径口径与 SSH/日志存储根共用 `host/storage-paths.js` 的那一份（不另算一遍
 * `LOCALAPPDATA` 的兜底）；这里原样转出，既有 import 不需要改。
 */
import { hostStorageBase, resolveHostDirectory } from '../host/storage-paths.js';
export { hostStorageBase, resolveHostDirectory };

/**
 * 解析当前平台用户主目录（与 Node `os.homedir()` 及 Rune `user_home()` 同口径）：
 * Windows 优先 `USERPROFILE`，缺失时拼 `HOMEDRIVE`+`HOMEPATH`，再兜底 `os.homedir()`；
 * 其它平台优先 `HOME`，缺失时兜底 `os.homedir()`。
 */
export function resolveUserHome({ env = process.env, platform = process.platform, fallback = os.homedir } = {}) {
  if (platform === 'win32') {
    const profile = typeof env?.USERPROFILE === 'string' ? env.USERPROFILE.trim() : '';
    if (profile !== '') return profile;
    const drive = typeof env?.HOMEDRIVE === 'string' ? env.HOMEDRIVE.trim() : '';
    const tail = typeof env?.HOMEPATH === 'string' ? env.HOMEPATH.trim() : '';
    if (drive !== '' && tail !== '') return `${drive}${tail}`;
    return fallback();
  }
  const posixHome = typeof env?.HOME === 'string' ? env.HOME.trim() : '';
  return posixHome !== '' ? posixHome : fallback();
}

/**
 * 规范化用于派生管道名的用户主目录：Windows 下同目录的大小写、正反斜杠、尾部斜杠差异
 * （如 `c:\users\alice` / `C:/Users/Alice/` / `C:\Users\Alice`）会算出不同哈希，导致桌面与
 * MCP 共享 `host.lock.json` 却落到不同命名管道。对真实存在的 Windows 路径取磁盘规范路径
 * （`realpathSync.native`），不存在的 Windows 盘符路径做斜杠与尾斜杠归一；POSIX 与合成
 * 路径保持原样（向后兼容既有契约哈希）。
 */
export function canonicalizeHome(home, platform = process.platform) {
  if (typeof home !== 'string') return '';
  const trimmed = home.trim();
  if (platform !== 'win32' || trimmed === '') return trimmed;
  const isWinDrive = /^[A-Za-z]:(?:[\\/]|$)/.test(trimmed);
  const isUnc = trimmed.startsWith('\\\\');
  if (!isWinDrive && !isUnc) return trimmed;
  if (process.platform === 'win32') {
    try {
      const real = realpathSync.native(trimmed);
      if (real.startsWith('\\\\?\\UNC\\')) return `\\\\${real.slice(8)}`;
      if (real.startsWith('\\\\?\\')) return real.slice(4);
      return real;
    } catch {
      // 不存在的测试路径回退纯字符串规范化。
    }
  }
  let normalized = trimmed.replace(/\//g, '\\').replace(/\\+$/, '');
  if (/^[A-Za-z]:$/.test(normalized)) normalized += '\\';
  return normalized;
}

/**
 * 管道名（§4.1）：`\\.\pipe\skylight.<sha256(canonicalHome)[:12]>`。
 *
 * 管道本身**就是**锁（§4.3 锁定规则），所以它必须按操作系统用户区分——同名管道在两个
 * 用户之间会撞车；用规范化 homedir 的哈希而不是用户名，是因为用户名大小写与域名写法不唯一。
 *
 * `instance` 缺省为空 = 契约里那个名字。它只给测试用：一条命名管道在同一台机器上只能被
 * 监听一次，同机并行跑的几组用例互不相干地抢同一个名字没有意义。
 */
export function pipePathFor({ platform = process.platform, home, env = process.env, instance = '' } = {}) {
  const resolvedHome = home === undefined ? resolveUserHome({ env, platform }) : home;
  const canonical = canonicalizeHome(resolvedHome, platform);
  const id = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 12);
  const suffix = instance === '' ? '' : `.${instance}`;
  return platform === 'win32'
    ? `\\\\.\\pipe\\skylight.${id}${suffix}`
    : path.join(os.tmpdir(), `skylight.${id}${suffix}.sock`);
}

/**
 * 校验从 `host.lock.json` 读出的 `pipe` 是否属于本实例域的合法 Skylight 管道名：
 * 绝不连任意外部管道/套接字，也不允许生产实例与隔离 `--instance` 跨界附着。
 */
export function isValidSkylightPipe(pipe, { platform = process.platform, instance = '' } = {}) {
  if (typeof pipe !== 'string' || pipe === '') return false;
  if (platform === 'win32') {
    const match = /^\\\\\.\\pipe\\skylight\.([0-9a-f]{12})(?:\.([A-Za-z0-9._-]{1,64}))?$/.exec(pipe);
    if (match === null) return false;
    return (match[2] ?? '') === instance;
  }
  const base = path.basename(pipe);
  if (path.dirname(pipe) !== os.tmpdir()) return false;
  const match = /^skylight\.([0-9a-f]{12})(?:\.([A-Za-z0-9._-]{1,64}))?\.sock$/.exec(base);
  if (match === null) return false;
  return (match[2] ?? '') === instance;
}

/** 从一条 Skylight 管道名提取实例后缀（空串 = 生产默认实例；非 Skylight 管道返回 null）。 */
export function pipeInstanceOf(pipe, { platform = process.platform } = {}) {
  if (typeof pipe !== 'string' || pipe === '') return null;
  if (platform === 'win32') {
    const match = /^\\\\\.\\pipe\\skylight\.[0-9a-f]{12}(?:\.([A-Za-z0-9._-]{1,64}))?$/.exec(pipe);
    return match === null ? null : (match[1] ?? '');
  }
  const base = path.basename(pipe);
  const match = /^skylight\.[0-9a-f]{12}(?:\.([A-Za-z0-9._-]{1,64}))?\.sock$/.exec(base);
  return match === null ? null : (match[1] ?? '');
}

/** 发现文件名（§3.7）：`host-<pid>-<token8>.json`。 */
export function discoveryFileName(pid, token) {
  const suffix = String(token).replace(/[^0-9a-z]/gi, '').slice(0, 8).toLowerCase() || 'anon';
  return `host-${pid}-${suffix}.json`;
}

/** §3.7 全部落点：测试可传 `directory` / `env` / `home` / `instance`，其余由契约公式推出。 */
export function resolveLockPaths({ directory, env = process.env, platform = process.platform, home, instance = '' } = {}) {
  const resolvedHome = home === undefined ? resolveUserHome({ env, platform }) : home;
  const dir = directory ?? resolveHostDirectory({ env, platform, home: resolvedHome });
  return {
    directory: dir,
    pipe: pipePathFor({ platform, home: resolvedHome, instance }),
    lockFile: join(dir, 'host.lock.json'),
  };
}

// ---------------------------------------------------------------- 发现文件（U7）

/**
 * root token 的字节数与最终长度（§4.1 / §6 写死）：32 字节随机 → base64url 43 字符。
 *
 * 数字只在这里出现一次：`host/client-registry.js` 直接 import 它，不另写一个 43。
 */
export const ROOT_TOKEN_BYTES = 32;
export const ROOT_TOKEN_LENGTH = 43;
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;

/**
 * 每次主机运行生成一把新的 root token。只写在发现文件里，只有壳/启动器读得到（§6）。
 *
 * 契约把这件事归 `app/announce.mjs`（它是 root token 的产地）；`host/client-registry.js`
 * 收下一把既有的令牌去比较，不负责造它——否则"令牌从哪来"就有了两个答案。
 */
export function generateRootToken() {
  return randomBytes(ROOT_TOKEN_BYTES).toString('base64url');
}

/** 形状校验：不是 43 字符 base64url 的 root token 是装配错误，早抛好过悄悄写进发现文件。 */
export function assertRootToken(value, name = 'root token') {
  if (typeof value !== 'string' || !BASE64URL_43.test(value)) {
    throw new TypeError(`${name} must be ${ROOT_TOKEN_LENGTH} base64url characters`);
  }
  return value;
}

/**
 * 读一份发现文件（§3.7）。读不懂、缺键、令牌形状不对一律返回 `null`：
 * 对调用方只有两种含义——"这里没有可用通告"和"有一份通告"，不存在半份。
 *
 * @param {string} file
 * @param {{ fs?: { readFile: Function }, assertToken?: (value: string) => string }} [options]
 * @returns {Promise<{ v: number, pid: number, url: string, token: string, startedAt?: number, protocol?: number, lock?: string } | null>}
 */
export async function readDiscoveryFile(file, { fs = { readFile }, assertToken = assertRootToken } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!Number.isInteger(parsed.pid) || typeof parsed.url !== 'string' || parsed.url === '') return null;
  try {
    assertToken(parsed.token);
  } catch {
    return null;
  }
  return parsed;
}
