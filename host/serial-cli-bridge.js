import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { errorDetails, failure, operationErrorMessage, sessionInfo } from './operation-result.js';
import { resolveScope } from './project-scope.js';
import { writeFileAtomically } from './ssh-storage.js';
import { decodeWriteData } from './write-data.js';
import { parseSerialOpenOptions } from './serial-open-options.js';
import { DEFAULT_EXEC_TIMEOUT_MS, execCommand } from './terminal-wait.js';
import { sanitizeTerminalText } from './terminal-text.js';

/**
 * 接头文件的固定目录：与临时目录策略无关。
 *
 * 工人的 TEMP 被沙箱重定向到会话私有目录，宿主如果按 os.tmpdir() 写，两边看到的
 * 就不是同一份文件——「宿主明明开着，工人报没开」。所以宿主写用户目录、命令行优先
 * 读它。Windows 用 %LOCALAPPDATA%；其它平台是「先找标准目录 $XDG_RUNTIME_DIR、
 * 找不到再退化 ~/.local/state」这一类做法（不是 ssh-storage 那套 DSH_HOME，两个模块
 * 的落点本来就不同，别混）。
 */
export function resolveStableDiscoveryDirectory({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  if (platform === 'win32') {
    const configured = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    const base = configured !== '' ? configured : path.join(home, 'AppData', 'Local');
    return path.join(base, 'dsh-serial-log');
  }
  const runtime = typeof env.XDG_RUNTIME_DIR === 'string' ? env.XDG_RUNTIME_DIR.trim() : '';
  const base = runtime !== '' ? runtime : path.join(home, '.local', 'state');
  return path.join(base, 'dsh-serial-log');
}

/**
 * 每个宿主实例一份：`cli-<pid>-<token 前 8 位>.json`。
 *
 * 只按 pid 命名会漏掉「同一进程里两个插件实例」——那种情况 pid 相同，后到者会把先到
 * 者的文件当成自己那份。名字里带上本实例 token 的前 8 位，两个实例就各有各的文件。
 */
export function instanceDiscoveryFileName(pid, token) {
  const suffix = String(token).replace(/[^0-9a-z]/gi, '').slice(0, 8).toLowerCase() || 'anon';
  return `cli-${pid}-${suffix}.json`;
}

/** 固定目录里「本卡写出的实例文件」的命名规则；命令行只扫这些，别的一概不碰。 */
const INSTANCE_DISCOVERY_FILE = /^cli-\d+-[0-9a-z]+\.json$/;

/** 这个文件名是不是某个宿主实例的接头文件。 */
export function isInstanceDiscoveryFileName(name) {
  return INSTANCE_DISCOVERY_FILE.test(name);
}

/** 本实例在固定目录里的那份接头文件。 */
export function instanceDiscoveryFile({ pid = process.pid, token, directory } = {}) {
  const base = directory ?? resolveStableDiscoveryDirectory();
  return path.join(base, instanceDiscoveryFileName(pid, token));
}

/**
 * 过渡期的老位置：还没升级的老 CLI 只读 `%TEMP%\dsh-serial-log-cli.json`，所以宿主
 * 额外写一份内容相同的到这里。全仓检出都换成新 CLI 之后，这一档连同双写一起撤掉。
 */
export function resolveLegacyDiscoveryFile({ env = process.env } = {}) {
  return path.join(env.TEMP?.trim() || env.TMP?.trim() || os.tmpdir(), 'dsh-serial-log-cli.json');
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_TOKEN_HEADER = 'x-serial-log-token';
const DEFAULT_STREAM_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const MAX_STREAM_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
// 接头文件里有 token：目录只给当前用户，文件只给当前用户读写。
const DISCOVERY_DIR_MODE = 0o700;
const DISCOVERY_FILE_MODE = 0o600;
// 与命令行同一个超时口径：判「别人的文件还活着」不能比命令行更急，否则会把「活但忙」
// 的宿主判死并覆盖它。
const DISCOVERY_HEALTH_TIMEOUT_MS = 1500;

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
 * 这个位置是不是已经被另一个活着的宿主占用：pid 活着，并且那个 url 的 /health 回的
 * 就是同一个 pid。读不出、明确没人应、pid 对不上都按已死处理——契约要的是「已死的
 * 旧文件直接覆盖」，在这里犹豫会让新宿主永远写不出接头文件。
 *
 * 探测超时（`unknown`）不当成占用：被写的是本实例自己那一份，拒写等于让自己隐身，
 * 代价远大于「把别人的老位置覆盖掉」（那份只是过渡期的兼容副本）。
 */
async function discoverySlotTaken(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object') return false;
  if (typeof parsed.url !== 'string' || parsed.url === '') return false;
  if (!isProcessAlive(parsed.pid)) return false;
  const probe = await probeHostHealth(parsed.url);
  return probe.state === 'alive' && probe.pid === parsed.pid;
}

/**
 * 往一个位置发布：别人的活文件不覆盖；写失败要留下一条能查的 warn（带路径与错误码，
 * 不带 token）——「宿主起来了、接头文件没写、谁都看不出来」正是本卡要消灭的状态。
 */
async function publishTo(file, payload) {
  try {
    if (await discoverySlotTaken(file)) return;
    await writeFileAtomically({
      path: file,
      text: JSON.stringify(payload, null, 2),
      directoryMode: DISCOVERY_DIR_MODE,
      fileMode: DISCOVERY_FILE_MODE,
    });
  } catch (error) {
    console.warn(`[serial-cli] 接头文件写入失败 ${file}${error?.code ? ` (${error.code})` : ''}`);
  }
}

/**
 * 只删自己那份：内容里的 token 与 pid 都要对得上，缺一不删。读不出来就**不动**——
 * 半截文件可能是别人正在原子替换中的临时产物，删它会让那个宿主立刻变透明（评审 S3）。
 */
function removeOwnDiscovery(file, token) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  if (parsed?.token !== token || parsed?.pid !== process.pid) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

/**
 * 接头文件写到哪：主位置（固定目录，每实例一份）+ 过渡期的老位置（`%TEMP%` 下那份，
 * 给还没升级的老 CLI 用），两处内容一致。
 *
 * 显式指定 discoveryFile、或设了 DSH_SERIAL_CLI_DISCOVERY_FILE，就只写那一份：测试与
 * 高级用户要的是「别去别处找」，也就不该往系统临时目录里写。
 */
function resolveDiscoveryTargets({ discoveryFile, legacyDiscoveryFile, token, env = process.env }) {
  const override = typeof env.DSH_SERIAL_CLI_DISCOVERY_FILE === 'string'
    ? env.DSH_SERIAL_CLI_DISCOVERY_FILE.trim()
    : '';
  const explicit = typeof discoveryFile === 'string' && discoveryFile !== '';
  const isolated = explicit || override !== '';
  const primary = explicit
    ? discoveryFile
    : (override !== '' ? override : instanceDiscoveryFile({ token }));
  const legacy = legacyDiscoveryFile === undefined
    ? (isolated ? null : resolveLegacyDiscoveryFile({ env }))
    : legacyDiscoveryFile;
  return { primary, legacy };
}

/** Strip ANSI escape sequences so CLI output is plain text for Agents. */
export function stripAnsi(text) {
  return typeof text === 'string' ? text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '') : text;
}

// ssh-exec 的入参裁决与 ssh_tool 的 exec 同口径（单行、8000 字符）：多行命令下 `; 标记`
// 只挂在最后一行，退出码只反映最后一行，与其让调用方误读，不如明确拒收。
const MAX_EXEC_COMMAND_CHARS = 8000;
// 与 ssh_tool 的 exec 同值：默认 10 秒、上限 10 分钟。
const MAX_EXEC_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * `--timeout`（毫秒）的裁决。非法值不静默回退：调用方要能看出自己给错了，
 * 与 `ssh_tool` 对同类输入直接报参数错误的做法对齐。
 *
 * @param {unknown} raw
 * @returns {{ ok: true, timeoutMs: number } | { ok: false, message: string }}
 */
function execTimeout(raw) {
  // 只有「没给」才是默认值。`null` 也按非法处理：CLI 把非数字转成 NaN 后 JSON 里就是 null，
  // 静默退回默认会让调用方永远看不出自己的参数写错了。
  if (raw === undefined) return { ok: true, timeoutMs: DEFAULT_EXEC_TIMEOUT_MS };
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    return { ok: false, message: '--timeout must be a positive integer in milliseconds' };
  }
  if (value > MAX_EXEC_TIMEOUT_MS) {
    return { ok: false, message: `--timeout must not exceed ${MAX_EXEC_TIMEOUT_MS}ms` };
  }
  return { ok: true, timeoutMs: value };
}

let execMarkerCounter = 0;

/**
 * 把一次 exec 包进「开始/结束标记」区间，让 stdout 从此有确定的边界。
 *
 * 为什么必须自己打标记，而不是拿回显行或 sentinel 行当锚点：回显会被终端折行，且
 * shell-integration 完成模式（远端 shell 发过 OSC 133/633 后）根本不打 sentinel——旧锚点
 * 整体失效，会把上一条命令的残留和旧提示符当成本次输出（评审 P0-2）。
 *
 * 标记字面量在线上用拆引号写法，回显里拼不出连续标记，所以只有远端真的执行了 printf 才认。
 * 结束标记**带前导换行**：命令最后一行不一定以 `\n` 结尾（printf、cat 无尾换行文件），没有它
 * END 会粘在那行尾部，整行等值判定落空、整段输出就丢了（复评 C-1）。与 buildSentinelCommand
 * 的 `printf '\n%s%d__\n'` 是同一个写法。
 *
 * 结束标记之后再用 `(exit $__dsh_rc)` 把用户命令的退出码交还给 shell：否则 exec 通道拿到的
 * `$?` 是最后那个 printf 的 0（sentinel 与 shell-integration 两种完成模式都靠 `$?`）。
 *
 * @param {string} command
 * @returns {{ begin: string, end: string, command: string }}
 */
function execMarkerCommand(command) {
  execMarkerCounter += 1;
  const token = `dsh${Date.now().toString(36)}${execMarkerCounter.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const begin = `__DSH_SSH_BEGIN_${token}__`;
  const end = `__DSH_SSH_END_${token}__`;
  const quoted = (marker) => `"${marker.slice(0, 5)}""${marker.slice(5)}"`;
  return {
    begin,
    end,
    command: `printf '%s\\n' ${quoted(begin)}; ${command}; __dsh_rc=$?; printf '\\n%s\\n' ${quoted(end)}; (exit $__dsh_rc)`,
  };
}

/**
 * 从屏幕文本里按本次 exec 的开始/结束标记切出 stdout。
 *
 * 终端只有一屏合并输出（stdout 与 stderr 已分不开），这里只回答「这一段屏幕属于本次命令」：
 *  - 两端标记都在：精确区间，`complete:true`；
 *  - 标记不全（缺 BEGIN 或 END）：不猜，stdout 留空，`complete:false`。
 *
 * 为什么「只有 END」也留空（复评 C-3 的裁定）：屏幕上「BEGIN 被长输出滚出屏了」与「BEGIN 从没
 * 打印出来」长得一模一样，后者会把 END 之前的旧提示符/上一条残留当成本次输出。宁可让调用方
 * 看到「这次没拿到输出」，也不交残渣；想拿长输出的尾部，缩小命令分次读即可。
 *
 * @param {{lines?: unknown[]} | null} screen
 * @param {{ begin: string, end: string }} markers
 * @returns {{ text: string, complete: boolean }}
 */
export function execOutputText(screen, markers) {
  const lines = Array.isArray(screen?.lines)
    ? screen.lines.map((line) => sanitizeTerminalText(typeof line === 'string' ? line : String(line ?? '')))
    : [];
  const at = (marker, from = 0) => {
    for (let index = from; index < lines.length; index += 1) {
      if (lines[index].trim() === marker) return index;
    }
    return -1;
  };
  const beginAt = at(markers.begin);
  const endAt = at(markers.end, Math.max(0, beginAt));
  if (beginAt >= 0 && endAt > beginAt) {
    const region = lines.slice(beginAt + 1, endAt);
    // 结束标记带前导换行：输出本来就以换行结尾时，区间末尾会多一个空行。去掉它，
    // 「有没有尾换行」就不再影响交付的文本（复评 C-1 的另一半）。
    if (region.length > 0 && region[region.length - 1] === '') region.pop();
    return { text: region.join('\n'), complete: true };
  }
  return { text: '', complete: false };
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'cli/body-too-large' }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/**
 * The one sentence the CLI gets for a session it cannot reach.
 *
 * It says "may", never "exists in project X": the code stays `session/not-found`
 * for both an unknown id and another project's id, so the message must not turn
 * the difference into something a caller can probe. It does say where to go.
 */
function sessionNotFoundCopy(sessionId) {
  return `no serial session ${String(sessionId)} in the current project; it may be closed, or owned by another project — use that project's window`;
}

/**
 * Local operation proxy for Agent-written background scripts.
 *
 * The plugin owns every serial session; scripts talk to this localhost bridge
 * instead of opening a COM port themselves. One random token is written to a
 * per-user discovery file so only local callers that can read it may connect.
 *
 * @param {{
 *   service: object,
 *   flashTool?: object | null,
 *   sshConnect?: { open: Function } | null,
 *   host?: string,
 *   port?: number,
 *   token?: string,
 *   discoveryFile?: string | null,
 *   legacyDiscoveryFile?: string | null,
 *   now?: () => number,
 * }} options
 */
export function createSerialCliBridge({
  service,
  flashTool = null,
  sshConnect = null,
  resolveCallerScope = null,
  host = '127.0.0.1',
  port = 0,
  token = randomUUID(),
  discoveryFile = null,
  legacyDiscoveryFile = undefined,
  now = Date.now,
} = {}) {
  if (service === null || typeof service !== 'object') {
    throw new TypeError('Serial CLI bridge requires the serial service');
  }

  const targets = resolveDiscoveryTargets({ discoveryFile, legacyDiscoveryFile, token });
  const discoveryPath = targets.primary;
  const legacyPath = targets.legacy;

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', `http://${host}`);
      if (request.method === 'GET' && url.pathname === '/health') {
        sendJson(response, 200, { ok: true, pid: process.pid, time: now() });
        return;
      }
      const provided = request.headers[DEFAULT_TOKEN_HEADER] ?? url.searchParams.get('token');
      if (provided !== token) {
        sendJson(response, 401, failure('cli/unauthorized', 'missing or invalid CLI token'));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/rpc') {
        const raw = await readBody(request);
        let payload;
        try {
          payload = raw === '' ? {} : JSON.parse(raw);
        } catch {
          sendJson(response, 400, failure('cli/invalid-json', 'request body is not valid JSON'));
          return;
        }
        const result = await handleRpc(payload);
        sendJson(response, result.ok === false ? 400 : 200, result);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/stream') {
        handleStream(request, response, url);
        return;
      }
      sendJson(response, 404, failure('cli/not-found', `no route ${request.method} ${url.pathname}`));
    } catch (error) {
      try {
        sendJson(response, 500, failure('cli/failed', error instanceof Error ? error.message : String(error)));
      } catch {
        // The socket may already be gone.
      }
    }
  });

  async function handleRpc(payload) {
    const action = typeof payload?.action === 'string' ? payload.action : '';
    // One place decides the caller's project, exactly as the RPC handler does:
    // a request that names a DSH Session gets the key the Host resolves for it.
    // Without this, `ssh-open --dsh-session` created a session in the default
    // project while `status --dsh-session` reported the real workspace.
    if (payload !== null && typeof payload === 'object' && typeof resolveCallerScope === 'function') {
      const derived = resolveCallerScope(payload.dshSessionId);
      if (typeof derived === 'string' && derived !== '') payload.projectKey = derived;
    }
    try {
      // 一个请求一个作用域：CLI 不新增 --project，没给就是默认项目（不是全部）。
      const scope = resolveScope({
        projectKey: payload?.projectKey,
        dshSessionId: payload?.dshSessionId,
      });
      if (action === 'status') {
        // `--dsh-session` reports the same key `session/list` filters by and
        // scopes the list the same way, so the CLI sees exactly what the panel
        // sees for that caller.
        const dshSessionId = typeof payload.dshSessionId === 'string' ? payload.dshSessionId.trim() : '';
        const projectKey = dshSessionId !== '' && typeof resolveCallerScope === 'function'
          ? resolveCallerScope(dshSessionId)
          : null;
        const sessions = typeof service.listSessions === 'function'
          ? service.listSessions({ scope })
          : [];
        if (dshSessionId === '') return { ok: true, action, sessions };
        return { ok: true, action, sessions, dshSessionId, projectKey };
      }
      if (action === 'open') {
        if (typeof service.open !== 'function') return failure('session/unavailable', 'serial service cannot open');
        // CLI 不加新参数；但服务端收到的字段和 RPC/工具按同一套词汇表裁决。
        const validation = parseSerialOpenOptions({
          path: payload.portPath,
          baudRate: payload.baudRate,
          kind: payload.kind,
          stableId: payload.stableId,
          autoReconnect: payload.autoReconnect,
          presencePolicy: payload.presencePolicy,
          absenceTimeoutMs: payload.absenceTimeoutMs,
          waitForDeviceMs: payload.waitForDeviceMs,
          reconnectDelaysMs: payload.reconnectDelaysMs,
          maxLines: payload.maxLines,
          maxBytes: payload.maxBytes,
          dataBits: payload.dataBits,
          parity: payload.parity,
          stopBits: payload.stopBits,
          flow: payload.flow,
          rts: payload.rts,
          dtr: payload.dtr,
        });
        if (!validation.ok) return failure('session/validation-failed', validation.message);
        const session = await service.open({
          ...validation.options,
          channel: 'cli',
          // 会话要落在调用方项目里，否则 `--dsh-session` 打开的会话随后
          // `close/read/write --dsh-session` 会被项目隔离挡在门外。
          ...typeof payload.projectKey === 'string' && payload.projectKey !== '' ? { projectKey: payload.projectKey } : {},
          ...scope.dshSessionId === null ? {} : { dshSessionId: scope.dshSessionId },
        });
        return { ok: true, action, session: sessionInfo(session) };
      }
      if (action === 'ssh-open') {
        if (sshConnect === null || typeof sshConnect.open !== 'function') {
          return failure('ssh/unavailable', 'serial service cannot open an SSH terminal');
        }
        // Same derivation as the RPC funnel: a caller that names a DSH Session
        // gets the project the Host resolves for it, so a session opened from
        // here lands where the panel will look for it. `scope` is resolved once
        // above and travels with the request — the assembly layer registers the
        // session in exactly that project.
        const options = { host: payload.host, user: payload.user, channel: 'cli', scope };
        const port = Number(payload.port);
        if (Number.isInteger(port) && port > 0) options.port = port;
        for (const key of ['identityFile', 'password', 'profileId', 'alias']) {
          if (typeof payload[key] === 'string' && payload[key] !== '') options[key] = payload[key];
        }
        if (payload.managedKey === true) options.managedKey = true;
        const session = await sshConnect.open(options);
        return { ok: true, action, session: sessionInfo(session) };
      }
      if (action === 'close') {
        if (typeof service.close !== 'function') return failure('session/unavailable', 'serial service cannot close');
        const closed = await service.close(payload.sessionId, { scope });
        return closed === false
          ? failure('session/not-found', sessionNotFoundCopy(payload.sessionId))
          : { ok: true, action, sessionId: payload.sessionId, closed: true };
      }
      if (action === 'read') {
        const session = typeof service.getSession === 'function' ? service.getSession(payload.sessionId, { scope }) : null;
        if (session === null) return failure('session/not-found', sessionNotFoundCopy(payload.sessionId));
        const snapshot = typeof session.getSnapshot === 'function' ? session.getSnapshot() : null;
        const lines = Array.isArray(snapshot?.lines) ? snapshot.lines : [];
        const limit = Number.isInteger(payload.limit) && payload.limit > 0 ? Math.min(payload.limit, 5000) : 200;
        // 游标是**当前缓冲内的绝对行号**（0 起）：窗口永远是最新 limit 行，游标只决定从哪一行
        // 开始交付；被窗口挤掉的那段用 dropped 报出去。不值得另存服务端偏移：缓冲被清空或会话
        // 重开时行号本来就会重新定基，这一条口径与 MCP 适配层 v0 现算的窗口起点完全一致。
        const windowStart = Math.max(0, lines.length - limit);
        // 越界（缓冲被清空 / 会话重开）按最新窗口重新定基，与适配层 `cursor <= total ? cursor
        // : windowStart` 同义：不钉在末尾、不报错、也不倒退。
        const asked = Number.isInteger(payload.cursor) && payload.cursor >= 0 && payload.cursor <= lines.length
          ? payload.cursor
          : windowStart;
        const from = Math.max(asked, windowStart);
        const window = lines.slice(from);
        const dropped = Math.max(0, windowStart - asked);
        return {
          ok: true,
          action,
          sessionId: payload.sessionId,
          totalLines: lines.length,
          cursor: from,
          nextCursor: from + window.length,
          ...dropped > 0 ? { dropped } : {},
          lines: window,
        };
      }
      if (action === 'write') {
        if (typeof service.write !== 'function') return failure('session/unavailable', 'serial service cannot write');
        // CLI 以前把 data 原样透传：没有上限、hex 也不校验。现在和 RPC/工具走同一份解码。
        const decoded = decodeWriteData({ data: payload.data, encoding: payload.encoding });
        if (!decoded.ok) return failure('cli/validation-failed', decoded.message);
        const result = await service.write(payload.sessionId, decoded.bytes, {
          scope,
          source: payload.source === 'human' ? 'human' : 'agent',
        });
        return { ok: true, action, sessionId: payload.sessionId, ...result };
      }
      if (action === 'ssh-write') {
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
        if (sessionId === '') return failure('cli/validation-failed', 'ssh-write requires a sessionId');
        if (typeof service.getSshTerminalSession !== 'function') {
          return failure('ssh/unavailable', 'ssh terminal service is unavailable');
        }
        const session = service.getSshTerminalSession(sessionId, { scope });
        if (session === null) return failure('session/not-found', `no SSH terminal session ${sessionId}`);
        const decoded = decodeWriteData({ data: payload.data, encoding: payload.encoding });
        if (!decoded.ok) return failure('cli/validation-failed', decoded.message);
        const result = await session.write(decoded.bytes, {
          source: 'agent',
          actor: 'agent',
          kind: 'input',
          // 转录里的那一行仍是调用方自己写的那句 data，和改前逐字相同。
          transcriptText: typeof payload.data === 'string' ? payload.data : undefined,
        });
        return { ok: true, action, sessionId, bytesWritten: result?.bytesWritten ?? decoded.bytes.length };
      }
      if (action === 'ssh-exec') {
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
        if (sessionId === '') return failure('cli/validation-failed', 'ssh-exec requires a sessionId');
        const command = typeof payload.command === 'string' ? payload.command.trim() : '';
        if (command === '') return failure('cli/validation-failed', 'ssh-exec requires a non-empty command');
        if (command.length > MAX_EXEC_COMMAND_CHARS) {
          return failure('cli/validation-failed', `ssh-exec command must be at most ${MAX_EXEC_COMMAND_CHARS} characters`);
        }
        if (/[\r\n]/.test(command)) {
          return failure('cli/validation-failed', 'ssh-exec command must be a single line; use ssh-write for interactive input');
        }
        const timeout = execTimeout(payload.timeoutMs);
        if (!timeout.ok) return failure('cli/validation-failed', timeout.message);
        if (typeof service.getSshTerminalSession !== 'function') {
          return failure('ssh/unavailable', 'ssh terminal service is unavailable');
        }
        // 作用域在请求入口就解析好了（与 main 的 ssh-write/read/open 同一套），取会话必须
        // 带上它：main 的 getSshTerminalSession 对 undefined scope 直接抛 TypeError。
        const session = service.getSshTerminalSession(sessionId, { scope });
        if (session === null) return failure('session/not-found', `no SSH terminal session ${sessionId}`);
        // 复用 ssh_tool 的 exec 通道：租约、命令守卫、标记协议、超时与断线都在那里收口，
        // 桥只负责把结果翻成 JSON。超时是 ssh/exec-timeout、断线是 ssh/disconnected，
        // 由下面的统一 catch 原样带走 code，命令行侧形态稳定。
        const markers = execMarkerCommand(command);
        const outcome = await execCommand({ session, command: markers.command, timeoutMs: timeout.timeoutMs });
        const output = execOutputText(outcome.screen, markers);
        return {
          ok: true,
          action,
          sessionId,
          stdout: output.text,
          // 终端屏幕上 stdout 与 stderr 已经合并，这里不假装能分开（README 有说明）。
          stderr: '',
          // 标记不全（输出太长滚出屏幕 / 标记被命令吞掉）时 stdout 只含能确认属于本次的部分；
          // 拿不到区间就留空，绝不把上一条命令的残渣当 stdout。
          stdoutComplete: output.complete,
          exitCode: outcome.exitCode,
          completion: outcome.completion,
        };
      }
      if (action === 'flash') {
        if (flashTool === null || typeof flashTool.execute !== 'function') {
          return failure('flash/unavailable', 'flash tool is unavailable');
        }
        const result = await flashTool.execute(payload.arguments ?? payload, {
          projectKey: scope.projectKey,
          ...scope.dshSessionId === null ? {} : { dshSessionId: scope.dshSessionId },
        });
        return { ok: result?.ok !== false, action, result };
      }
      return failure('cli/invalid-action', `unknown action ${JSON.stringify(action)}`);
    } catch (error) {
      // CLI 的唯一出口就是这份 JSON：给它中文可读文案 + code + cause，
      // CLI 不必懂 code 也能把「句柄没交还」和「端口打不开」讲成两件事。
      return failure(
        typeof error?.code === 'string' ? error.code : 'cli/failed',
        operationErrorMessage(error),
        { details: errorDetails(error) },
      );
    }
  }

  function handleStream(request, response, url) {
    const sessionId = url.searchParams.get('sessionId') ?? '';
    const pattern = url.searchParams.get('pattern') ?? '';
    const matchMode = url.searchParams.get('matchMode') === 'regex' ? 'regex' : 'substring';
    const rawTimeout = url.searchParams.get('timeoutMs');
    const timeoutMs = rawTimeout === null || rawTimeout === ''
      ? DEFAULT_STREAM_TIMEOUT_MS
      : Number(rawTimeout);
    const maxMatches = Number(url.searchParams.get('maxMatches') ?? 1);
    if (sessionId === '' || pattern === '') {
      sendJson(response, 400, failure('cli/invalid-argument', 'stream requires sessionId and pattern'));
      return;
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_STREAM_TIMEOUT_MS) {
      sendJson(response, 400, failure(
        'cli/invalid-timeout',
        `timeoutMs must be a positive integer up to ${MAX_STREAM_TIMEOUT_MS} (7 days); permanent streams are not allowed`,
      ));
      return;
    }
    let matcher;
    try {
      matcher = matchMode === 'regex' ? new RegExp(pattern, 'u') : null;
    } catch (error) {
      sendJson(response, 400, failure('cli/invalid-pattern', `invalid regex: ${error.message}`));
      return;
    }

    // The read path is a read: `tail` used to subscribe to every serial line in
    // the Host and filter by id, so a guessed id in another project still
    // streamed that project's content. The scope is derived exactly like /rpc,
    // and the session has to be found inside it before any subscription exists.
    let scope;
    try {
      const dshSessionId = url.searchParams.get('dshSessionId') ?? '';
      const derived = typeof resolveCallerScope === 'function' ? resolveCallerScope(dshSessionId) : null;
      const namedKey = url.searchParams.get('projectKey');
      scope = resolveScope({
        projectKey: typeof derived === 'string' && derived !== '' ? derived : namedKey ?? undefined,
        dshSessionId,
      });
    } catch (error) {
      sendJson(response, 400, failure('cli/invalid-argument', error instanceof Error ? error.message : String(error)));
      return;
    }
    const target = typeof service.findSerialSession === 'function'
      ? service.findSerialSession({ sessionId, scope })
      : (typeof service.getSession === 'function' ? service.getSession(sessionId, { scope }) : null);
    if (target === null || target === undefined) {
      sendJson(response, 404, failure('session/not-found', sessionNotFoundCopy(sessionId)));
      return;
    }

    response.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    const write = (payload) => {
      try {
        response.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // The reader may have disconnected.
      }
    };
    // Flush headers immediately so the CLI knows the subscription is live.
    write({ type: 'ready', sessionId });
    let matches = 0;
    let finished = false;
    const finish = (payload) => {
      if (finished) return;
      finished = true;
      write(payload);
      cleanup();
      try {
        response.end();
      } catch {}
    };
    const onLine = ({ sessionId: id, line }) => {
      if (id !== sessionId || finished) return;
      const text = typeof line?.text === 'string' ? line.text : '';
      const matched = matchMode === 'regex' ? matcher.test(text) : text.includes(pattern);
      if (!matched) return;
      matches += 1;
      write({ type: 'match', sessionId, index: matches, line });
      if (matches >= (Number.isInteger(maxMatches) && maxMatches > 0 ? maxMatches : 1)) {
        finish({ type: 'done', sessionId, matches });
      }
    };
    const off = typeof service.onLine === 'function' ? service.onLine(onLine) : null;
    const timer = setTimeout(() => finish({ type: 'timeout', sessionId, matches }), timeoutMs);
    timer?.unref?.();
    const cleanup = () => {
      try {
        off?.();
      } catch {}
      if (timer !== null) clearTimeout(timer);
    };
    response.on('close', cleanup);
  }

  /**
   * 把接头文件写到两处：固定目录里自己那份，以及过渡期给老 CLI 用的 `%TEMP%` 那份，
   * 内容逐字相同。两处都守「别人的活文件不覆盖」——覆盖它会让那个宿主的命令行调用
   * 全部 401。
   */
  async function publishDiscovery(url) {
    const payload = { url, token, pid: process.pid };
    await publishTo(discoveryPath, payload);
    if (legacyPath !== null) await publishTo(legacyPath, payload);
  }

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address !== null ? address.port : port;
      const endpoint = `http://${host}:${actualPort}`;
      // Do not keep a test process (or an unloading Host) alive by the listener.
      server.unref?.();
      // ready 覆盖「接头文件已落盘」：`host open` 与测试拿到 ready 就能读到它。
      void publishDiscovery(endpoint).then(() => resolve({ url: endpoint, token }));
    });
  });

  return {
    server,
    ready,
    get url() {
      return server.address();
    },
    token,
    discoveryFile: discoveryPath,
    dispose() {
      // 正常退出把自己写的那两处清掉；别人的活文件不碰（token + pid 双重比对）。
      removeOwnDiscovery(discoveryPath, token);
      if (legacyPath !== null) removeOwnDiscovery(legacyPath, token);
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
