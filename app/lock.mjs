import { spawn as nodeSpawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failure } from '../host/operation-result.js';
import { DEV_SESSION_MODEL_VERSION, PROTOCOL_VERSION, TIMEOUTS } from '../host/protocol.js';
import {
  discoveryFileName,
  isProcessAlive as defaultIsProcessAlive,
  isValidSkylightPipe,
  pipeInstanceOf,
  probeHostHealth,
  writeFileAtomically,
} from './announce.mjs';
import { waitForHost, readDiscovery } from './launch.mjs';

/**
 * 启动器（§4.3 L1–L3）：先问管道，问不到再证明"上一个死了"，最后才 spawn。
 *
 * 三条写死的规则都在这里，别处不要再写一遍：
 *   1. 管道有 hello 就绝不启动第二个（L1）；
 *   2. "锁主人已死"只有两个证据：`isProcessAlive(pid)` 说死了，或者 pid 活着但 `/health`
 *      回的 pid 不是它；拿不到证据先重试一次 hello（L2）；
 *   3. 接管前提三条全满足才许删 `host.lock.json`：管道无 hello、主人已死、线索可解析；
 *      任何一条不满足 → `host/already-running`（§4.3 锁定规则）。
 *
 * 平台信号语义不在这里重述：判 pid 死活只调 `isProcessAlive`，判端点只调 `probeHostHealth`。
 */

/** L2 的"证据不足先重试一次 hello"：`+1` 就是那一次。 */
export const HELLO_RETRY_COUNT = 1;
/** 两次 hello 之间给对面一个应答窗口（不等满 1.5s 是因为重试本身也受 1.5s 约束）。 */
const HELLO_RETRY_GAP_MS = 150;
/** 管道回应 `state:"starting"` 时最多等待它进入 `running` 的轮询次数（50 × 100ms = 5s）。 */
const STARTING_POLL_LIMIT = 50;

const sleepOf = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

/**
 * 让出一次事件循环：用**计时器**轮，不用 `setImmediate`——在 I/O 回调链里 `setImmediate` 与
 * 微任务处在同一轮，子进程的 `exit` 与兄弟计时器（`sleep`）都可能被饿死；计时器一定排到
 * 后面那一轮。
 *
 * 这里刻意**不** `unref`：让出的这一轮正是等子进程 `exit` 的那一轮，计时器若被 unref，
 * 事件循环在"没有别的活"时可能直接退出，退出事件就永远轮不到派发。
 */
function yieldTurn() {
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

/**
 * 连一次管道、发一条 hello、等一行回应，并保留可诊断的失败分类：
 * - `{ ok: true, reply }`：拿到合法 v1 hello 回应；
 * - `{ ok: false, kind: 'permission-denied', code, message }`：`EACCES`/`EPERM`（权限不符，绝不可当"无主"删锁或重复启动）；
 * - `{ ok: false, kind: 'not-found', code }`：`ENOENT`/`ECONNREFUSED`（没有管道在听）；
 * - `{ ok: false, kind: 'no-answer', code }`：超时、EOF 或非 hello 形状。
 */
export async function helloOnPipeDetailed(pipePath, {
  connectTimeoutMs = TIMEOUTS.PIPE_CONNECT_MS,
  helloTimeoutMs = TIMEOUTS.PIPE_HELLO_MS,
} = {}) {
  const socket = createConnection(pipePath);
  try {
    let buffered = '';
    let helloDeadline = null;
    let lineResolve = () => {};
    const lineSignal = new Promise((resolve) => { lineResolve = resolve; });
    const deliver = () => {
      const at = buffered.indexOf('\n');
      if (at < 0) return;
      clearTimeout(helloDeadline);
      lineResolve(buffered.slice(0, at));
    };
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      deliver();
    });
    socket.once('connect', () => {
      // 请求只能在连接之后发（管道拒绝在连接前写）；`data` 已经挂好，应答多快回来都接得住。
      socket.write(`${JSON.stringify({ v: 1, op: 'hello' })}\n`);
      // 兜底：应答在 connect 回调之前就已经落在缓冲区里。
      deliver();
    });
    socket.once('error', () => { clearTimeout(helloDeadline); lineResolve(''); });
    socket.once('end', () => { clearTimeout(helloDeadline); lineResolve(''); });
    helloDeadline = setTimeout(() => lineResolve(''), helloTimeoutMs);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })), connectTimeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    const line = await lineSignal;
    if (line === '') return { ok: false, kind: 'no-answer' };
    const reply = JSON.parse(line);
    // 只认 v1 的 hello 形状：别的形状不是我们的管道主人（可能是别人的管道被复用了）。
    return reply?.v === 1 && reply?.op === 'hello' && reply?.ok === true
      ? { ok: true, reply }
      : { ok: false, kind: 'no-answer' };
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : undefined;
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        ok: false,
        kind: 'permission-denied',
        code,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (code === 'ENOENT' || code === 'ECONNREFUSED') {
      return { ok: false, kind: 'not-found', code };
    }
    return { ok: false, kind: 'no-answer', ...(code === undefined ? {} : { code }) };
  } finally {
    socket.destroy();
  }
}

/**
 * 连一次管道、发一条 hello、等一行回应。任何失败（没有管道、连不上、超时、回的不是 hello）
 * 都返回 null——对外部直接调用方保持既有返回值形状。
 *
 * @returns {Promise<object | null>} 回应对象，或 null
 */
export async function helloOnPipe(pipePath, options) {
  const result = await helloOnPipeDetailed(pipePath, options);
  return result.ok ? result.reply : null;
}

/**
 * 读 `host.lock.json`（只是"尸检线索"，§4.3）。
 *
 * 结果三态：`{value}` 有线索；`{value: undefined}` 确认没有（ENOENT）；`{error}` 有文件却
 * 读不出来或不是我们认识的形状——接管时这一条会挡住删除（条件 3）。
 */
export async function readLockFile(lockFile) {
  let text;
  try {
    text = await readFile(lockFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { value: undefined };
    return { error };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { error };
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.v !== 1 || !Number.isInteger(parsed.pid)) {
    return { error: Object.assign(new Error(`${lockFile} is not a v1 host.lock.json`), { code: 'EINVALID' }) };
  }
  return { value: parsed };
}

/**
 * L2：锁主人死了吗？答 `{dead: true, reason}` / `{dead: false}`。
 *
 * 只有两种证据算"死了"：`isProcessAlive(pid)` 说死了，或者 `/health` 回的 pid 不是它。
 * `/health` 的 `unknown`（问了没回）永远不是证据——那是"拿不到"，拿不到就按"还活着"处理，
 * 宁可报 `host/already-running` 也不多开一个。
 */
async function ownerIsDead(clues, probeHealth, isProcessAlive = defaultIsProcessAlive) {
  if (clues === undefined) return { dead: true, reason: 'no-clue' }; // 没有主人：没人可判
  // 主人只在发现文件里报 url，才值得打 /health；线索里没有可打的地址就只看 pid。
  const discovery = typeof clues.discoveryFile === 'string' && clues.discoveryFile !== ''
    ? await readDiscoveryFile(clues.discoveryFile)
    : null;
  if (discovery !== null) {
    const health = await probeHealth(discovery.url);
    if (health.state === 'alive' && health.pid !== clues.pid) return { dead: true, reason: 'health-pid-mismatch' };
  }
  return isProcessAlive(clues.pid) === false ? { dead: true, reason: 'pid-dead' } : { dead: false };
}

async function readDiscoveryFile(discoveryFile) {
  try {
    const parsed = JSON.parse(await readFile(discoveryFile, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && typeof parsed.url === 'string' && parsed.url !== ''
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** 判断 hello 回应的协议/模型版本是否与当前启动器一致；缺失或不符时返回结构化拒绝对象。 */
function protocolMismatchOf(answer, pipe) {
  const pid = Number.isInteger(answer?.pid) ? answer.pid : null;
  if (answer?.protocol === undefined) {
    return {
      outcome: 'rejected',
      code: 'host/protocol-mismatch',
      message: `hello 缺少 protocol（pipe=${pipe}）`,
      details: {
        reason: 'protocol-mismatch',
        protocol: null,
        expected: PROTOCOL_VERSION,
        pid,
        pipe,
      },
    };
  }
  if (answer.protocol !== PROTOCOL_VERSION) {
    return {
      outcome: 'rejected',
      code: 'host/protocol-mismatch',
      message: `主机 protocol 是 ${answer.protocol}，启动器要 ${PROTOCOL_VERSION}`,
      details: {
        reason: 'protocol-mismatch',
        protocol: answer.protocol,
        expected: PROTOCOL_VERSION,
        pid,
        pipe,
      },
    };
  }
  if (answer?.devSessionModelVersion === undefined) {
    return {
      outcome: 'rejected',
      code: 'host/protocol-mismatch',
      message: `hello 缺少 devSessionModelVersion（pipe=${pipe}）`,
      details: {
        reason: 'dev-session-model-mismatch',
        devSessionModelVersion: null,
        expected: DEV_SESSION_MODEL_VERSION,
        pid,
        pipe,
      },
    };
  }
  if (answer.devSessionModelVersion !== DEV_SESSION_MODEL_VERSION) {
    return {
      outcome: 'rejected',
      code: 'host/protocol-mismatch',
      message: `主机 devSessionModelVersion 是 ${answer.devSessionModelVersion}，启动器要 ${DEV_SESSION_MODEL_VERSION}`,
      details: {
        reason: 'dev-session-model-mismatch',
        devSessionModelVersion: answer.devSessionModelVersion,
        expected: DEV_SESSION_MODEL_VERSION,
        pid,
        pipe,
      },
    };
  }
  return null;
}

/** 锁文件记录的备用管道是否合法且属于同一实例域（绝不跨生产/隔离实例，也不连非 Skylight 管道）。 */
function isCompatibleLockPipe(lockPipe, expectedPipe) {
  if (typeof lockPipe !== 'string' || lockPipe === '' || lockPipe === expectedPipe) return false;
  const expectedInstance = pipeInstanceOf(expectedPipe);
  if (expectedInstance === null) return false;
  return isValidSkylightPipe(lockPipe, { instance: expectedInstance });
}

/** 统一执行一次管道 hello，区分权限拒绝（EACCES/EPERM）与无应答。 */
async function invokeHello(hello, targetPipe) {
  if (hello === helloOnPipe) return helloOnPipeDetailed(targetPipe);
  try {
    const reply = await hello(targetPipe);
    return reply !== null && reply !== undefined ? { ok: true, reply } : { ok: false, kind: 'no-answer' };
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : undefined;
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        ok: false,
        kind: 'permission-denied',
        code,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    throw error;
  }
}

function permissionDeniedOutcome(targetPipe, probeResult) {
  const code = probeResult?.code ?? 'EACCES';
  return {
    outcome: 'rejected',
    code: 'host/already-running',
    message: `无权访问 Host 管道 ${targetPipe}（${code}）；请确认桌面与 MCP 使用同一用户与权限级别`,
    details: { reason: 'permission-denied', pipe: targetPipe, code },
  };
}

/** 校验已拿到的 hello 应答：协议/模型版本（含缺失）、starting 短暂轮询、/health pid 矛盾检查。 */
async function evaluateHelloAnswer({ initialAnswer, targetPipe, hello, probeHealth, sleep, extra = {} }) {
  let answer = initialAnswer;
  const initialMismatch = protocolMismatchOf(answer, targetPipe);
  if (initialMismatch !== null) return initialMismatch;
  // 主机刚绑上管道、尚在写发现文件/切 running 时：短暂轮询等它切到 running，不误判异常。
  if (answer?.state === 'starting') {
    for (let poll = 0; poll < STARTING_POLL_LIMIT; poll += 1) {
      await sleep(TIMEOUTS.HOST_READY_POLL_MS);
      const next = await invokeHello(hello, targetPipe);
      if (next.ok !== true) {
        if (next.kind === 'permission-denied') return permissionDeniedOutcome(targetPipe, next);
        break;
      }
      answer = next.reply;
      const mismatch = protocolMismatchOf(answer, targetPipe);
      if (mismatch !== null) return mismatch;
      if (answer?.state !== 'starting') break;
    }
  }
  // 门有人应，但答的 pid 与 /health 矛盾（条件 2）：两条证据只可能一来一假，
  // /health 是端点自己报的、必须真在服务，所以取 /health。
  if (await contradicts(answer, probeHealth)) {
    return {
      outcome: 'alive',
      reason: 'health-pid-mismatch',
      details: { reason: 'health-pid-mismatch', pid: answer?.pid ?? null, pipe: targetPipe },
    };
  }
  return { outcome: 'attach', hello: answer, ...extra };
}

/**
 * L1 → L2：门有没有人应；没人应的话先核对锁文件记录的同域管道（解决同用户不同 USERPROFILE
 * 写法或自定义 USERPROFILE 共享 LOCALAPPDATA 时的管道分裂），再判主人死没死。
 *
 * @returns {Promise<
 *   | { outcome: 'attach', hello: object, viaLockPipe?: string }
 *   | { outcome: 'takeover', clues: object | undefined, reason: string }
 *   | { outcome: 'alive', reason: string, details?: object }
 *   | { outcome: 'rejected', code: string, message: string, details?: object }
 * >}
 */
export async function probeInstance({
  pipe,
  lockFile,
  hello,
  probeHealth,
  readLock = readLockFile,
  retry = HELLO_RETRY_COUNT,
  sleep = sleepOf,
  isProcessAlive = defaultIsProcessAlive,
}) {
  const evaluateAnswer = (initialAnswer, targetPipe, extra = {}) =>
    evaluateHelloAnswer({ initialAnswer, targetPipe, hello, probeHealth, sleep, extra });

  for (let attempt = 0; attempt <= retry; attempt += 1) {
    if (attempt > 0) await sleep(HELLO_RETRY_GAP_MS);
    const probed = await invokeHello(hello, pipe);
    if (probed.ok !== true) {
      if (probed.kind === 'permission-denied') return permissionDeniedOutcome(pipe, probed);
      continue;
    }
    return evaluateAnswer(probed.reply, pipe);
  }
  const clues = await readLock(lockFile);
  // 条件 3：线索读不出来 = 不知道它是谁，不许按"死人"处理。
  if (clues.error !== undefined) {
    return {
      outcome: 'alive',
      reason: 'lock-file-unreadable',
      details: {
        reason: 'lock-file-unreadable',
        lockFile,
        pipe,
        error: clues.error?.code ?? clues.error?.message ?? 'invalid',
      },
    };
  }
  // 同一锁目录里记录了另一条同域 Skylight 管道（例如 MCP 与桌面共享 LOCALAPPDATA 但 USERPROFILE 不同）：
  // 先通过该管道做完整 hello + pid + 协议 + /health 核验，全部通过则直接附着，不重复起实例也不报误杀。
  const lockPipe = clues.value?.pipe;
  if (clues.value !== undefined && isCompatibleLockPipe(lockPipe, pipe)) {
    const alt = await invokeHello(hello, lockPipe);
    if (alt.ok !== true) {
      if (alt.kind === 'permission-denied') return permissionDeniedOutcome(lockPipe, alt);
    } else if (alt.reply?.pid === clues.value.pid) {
      return evaluateAnswer(alt.reply, lockPipe, { viaLockPipe: lockPipe });
    }
  }
  const verdict = await ownerIsDead(clues.value, probeHealth, isProcessAlive);
  if (verdict.dead) return { outcome: 'takeover', clues: clues.value, reason: verdict.reason };
  return {
    outcome: 'alive',
    reason: 'owner-alive',
    details: {
      reason: 'owner-alive',
      pid: clues.value?.pid ?? null,
      expectedPipe: pipe,
      lockPipe: typeof lockPipe === 'string' ? lockPipe : null,
      lockFile,
    },
  };
}

/** hello 说 running，而它自己的发现文件指向的 `/health` 报了别的 pid。 */
async function contradicts(answer, probeHealth) {
  const discovery = typeof answer.discoveryFile === 'string' && answer.discoveryFile !== ''
    ? await readDiscoveryFile(answer.discoveryFile)
    : null;
  if (discovery === null) return false;
  const health = await probeHealth(discovery.url);
  return health.state === 'alive' && Number.isInteger(answer.pid) && health.pid !== answer.pid;
}

/**
 * §4.1 的 hello 回应：管道被同机任何用户连上也只能得到"有一个主机、pid 是多少、通告文件在哪"。
 * token 只出现在发现文件里，**这里一个字段都不许加**（`lock: hello never returns the token` 守着）。
 */
export function helloPayload({ pid, discoveryFile, state = 'running', startedAt = Date.now() }) {
  return {
    v: 1,
    op: 'hello',
    ok: true,
    pid,
    state,
    protocol: PROTOCOL_VERSION,
    devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
    startedAt,
    discoveryFile,
  };
}

/**
 * 拉主机用的 Node 可执行文件。
 *
 * 普通 Node 进程里就是它自己。壳（Electron）里 `process.execPath` 是 electron.exe，但
 * `npm start` 会把系统 node 的路径放进 `npm_node_execpath`——优先用它，主机就是真正的
 * node.exe（诊断、进程列表与证据都直白）。拿不到时退回 electron.exe + ELECTRON_RUN_AS_NODE。
 */
function defaultNodeExecutable() {
  if (process.versions.electron === undefined) return process.execPath;
  const npmNode = process.env.npm_node_execpath;
  return typeof npmNode === 'string' && npmNode !== '' ? npmNode : process.execPath;
}

/**
 * 主机进程的默认 `cwd`。
 *
 * 开发时（`npm start` / `node app/main.mjs`）就是本模块所在的 `app/` 目录。打包后模块住在
 * `resources/app.asar/app`：asar 是**文件**，不是目录，拿它当 `cwd` 会让 spawn 直接 ENOENT。
 * 打包产物的安装根目录是 exe 所在目录（`win-unpacked` / NSIS 安装目录），
 * 这与 `app.asar` 旁的 `app.asar.unpacked`、`resources` 的相对位置也一致。
 */
export function defaultInstallDirectory({ moduleUrl = import.meta.url, execPath = process.execPath } = {}) {
  const here = dirname(fileURLToPath(moduleUrl));
  return /(?:^|[\\/])app\.asar(?:[\\/]|$)/.test(here) ? dirname(execPath) : here;
}

/**
 * L3 的 spawn：detached、隐藏窗口、`cwd` = 安装目录，壳开关只有 `--shell=never|auto`。
 *
 * `cwd` 必须是真实存在的安装目录：主机按相对路径找客户端资源与迁移文件，从启动器自己的
 * 工作目录拉起会让它们全部落到别处；打包后更是不能落在 `app.asar` 里（见上）。
 * 安装器不传 `cwd` 时按 `defaultInstallDirectory()` 算，而不是 `dirname(entry)`——
 * `entry` 也可以是一组 argv（测试替身）。
 */
export function buildHostSpawn({
  entry = fileURLToPath(new URL('./main.mjs', import.meta.url)),
  node = defaultNodeExecutable(),
  spawn = nodeSpawn,
  installDirectory = defaultInstallDirectory(),
  env: defaultEnv,
  instance = '',
  /**
   * 壳（Electron 主进程）里 `process.execPath` 是 electron.exe：只换可执行文件会让主机变成
   * 第二个 Electron 应用（不再有 Node 的语义，GUI 进程也可能不退出）。带上
   * `ELECTRON_RUN_AS_NODE=1` 才是「同一个可执行文件，按 Node 跑」。代理/CLI 在真 node 下
   * 跑时这一项为 false，命令行与 U39 逐字一致。打包后同理：`process.execPath` 是
   * `Skylight.exe`，靠这个开关才会以 Node 模式执行 `app/main.mjs`。
   */
  electronRunAsNode = process.versions.electron !== undefined && node === process.execPath,
} = {}) {
  return ({ shellMode, cwd = installDirectory, env = defaultEnv ?? process.env } = {}) => {
    if (shellMode !== 'never' && shellMode !== 'auto') {
      throw new TypeError('host spawn shell switch must be --shell=never|auto');
    }
    const args = Array.isArray(entry) ? [...entry] : [entry];
    const spawnArgs = [...args, `--shell=${shellMode}`];
    if (typeof instance === 'string' && instance !== '') {
      spawnArgs.push(`--instance=${instance}`);
    }
    return spawn(node, spawnArgs, {
      cwd,
      // 不改写调用方的 env 对象：接管/等就绪的那一侧还在用它。
      env: electronRunAsNode ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
      detached: true,
      windowsHide: true,
      // 主机的 stdout/stderr 只用来报启动失败（exit 1 的尾行）；不让它继承启动器的终端。
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
}

/** 子进程退出码：`exit` 事件报的数字码；被信号杀掉时没有码（`null`）。 */
function exitCodeOf(exit) {
  if (exit === null || typeof exit !== 'object') return null;
  return Number.isInteger(exit.code) ? exit.code : null;
}

/** stderr 只留尾部：P12 只显示最后一行（§4.6 `host/start-failed`），积压再多也不涨内存。 */
const STDERR_TAIL_CHARS = 4096;

/**
 * 订阅"我 spawn 的那个子进程"的真实生命周期（§4.3 L4 的"进程提前退出"）。返回
 * `{exited, code, tail}`：`exited` 只结算一次，`code` / `tail` 在回调那一刻就已写好。
 *
 * 只认 Node `ChildProcess` 的公开事件：`exit` 给退出码，`close` 在该进程的 stdio 也关了之后
 * 才发；`exit` 先到时不等 `close`（stderr 用 `data` 边到边攒）。监听在**第一次 await 之前**
 * 同步挂上，退出码在回调执行的那一刻就记下来——`exited` 一旦结算，之后再挂的 `then` 拿不到
 * 回调，所以 `code` 不能延迟到 `then` 里才写。
 */
export function watchChild(child) {
  let exit = null;
  let stderrTail = '';
  let markExit = () => {};

  const stderr = child?.stderr;
  if (stderr !== null && typeof stderr === 'object' && typeof stderr.on === 'function') {
    stderr.setEncoding?.('utf8');
    stderr.on('data', (chunk) => {
      // 用 `+=` 拼字符串而不是数组：夹具里的 `stderr` 常常就是 EventEmitter 本身。
      stderrTail = (stderrTail + String(chunk)).slice(-STDERR_TAIL_CHARS);
    });
    // 子进程自己崩在 stderr 上：那是它的事，不能变成启动器的未处理异常。
    stderr.on('error', () => {});
  }

  const exitSignal = new Promise((resolve) => { markExit = resolve; });
  const record = (code) => {
    if (exit !== null) return;
    exit = { code: Number.isInteger(code) ? code : null, signal: null };
    markExit(exit);
  };
  // `error` 事件只有真 ChildProcess（spawn 失败）才有；测试夹具用的是普通 EventEmitter，
  // 给它挂 `error` 监听会把 `emit('error')` 的默认抛错语义改成静默忽略，不能这么做。
  // 判据用 `spawnfile`（真 ChildProcess 独有）——不能用 `pid`：夹具里 `pid` 是 4242 这种假值。
  const isChildProcess = typeof child?.on === 'function' && typeof child?.spawnfile === 'string';
  const canEmit = typeof child?.once === 'function';
  if (canEmit) {
    child.once('exit', (code) => record(code));
    child.once('close', (code) => record(code));
    if (isChildProcess) child.once('error', () => record(null));
  }
  // 订阅之前它就已经退出了（`exitCode` 只在退出之后才有）：这个形状也要结算，否则永远等不到事件。
  // 真 ChildProcess 的退出事件是异步派发的，挂上监听就不会漏；这条只兜住"拿到手就已经死了"。
  if (Number.isInteger(child?.exitCode)) record(child.exitCode);

  return {
    exited: exitSignal,
    get code() { return exitCodeOf(exit); },
    get tail() {
      return stderrTail.trim().split(/\r?\n/).filter((line) => line !== '').at(-1) ?? undefined;
    },
  };
}

/**
 * 等我们的子进程：要么提前退出（exit 1 / exit 2 / 被信号杀掉 / spawn 失败），要么 60s 到点。
 *
 * 只认**一份**订阅：组合根在 spawn 之后立刻挂的 `watched`，没有才自己 `watchChild`。订阅对象
 * 只建一次，所以不会出现"第二次 `once('exit')` 挂得比事件晚、永远等不到"的双重订阅（评审 B1）。
 *
 * 退出靠事件；60s 上限靠**真实** `sleep` 的累计量，不看注入的 `now()`：注入的时钟与注入的
 * sleep 本来就不必一致（评审 §3.4 的死循环隐患就是靠 `then(() => deadline - now())` 判预算）。
 *
 * `probe` 是可选的"就绪了吗"读取器：健康的子进程**永远不会自己退出**，只等 exit 的话
 * 一条真 spawn 的成功路径只能等满 60s 再判超时。每轮先问 probe，它先给出结果就算它赢。
 */
export function settleProcess({ child, watch = watchChild, watched, deadline, now = Date.now, sleep = sleepOf, probe = null }) {
  const scope = watched ?? watch(child);
  const exited = scope.exited.then(() => ({ exited: true, ready: false, code: scope.code }));
  if (scope.code !== null) return Promise.resolve({ exited: true, ready: false, code: scope.code });
  let spent = 0;
  // 额度按调用那一刻的时钟算：`now` 可以是被注入的假钟，deadline 与它是同一套刻度。
  const budget = Math.max(0, deadline - now());
  const tick = () => Math.max(0, Math.min(TIMEOUTS.HOST_READY_POLL_MS, budget - spent));
  const run = async () => {
    for (;;) {
      // 先问就绪：真子进程不会自己退出，只盯 exit 等于放弃成功路径。
      if (typeof probe === 'function') {
        const seen = await probe();
        if (seen !== null && seen !== undefined) return { exited: false, ready: true, ...seen };
        // probe 期间子进程退出了：交给下面的 exit 分支结算。
        if (scope.code !== null) return { exited: true, ready: false, code: scope.code };
        // probe 花掉的时间也算进 60s：只连不答的管道不许把上限拖长。
        if (now() >= deadline) return { exited: false, ready: false };
      }
      const ms = tick();
      // 额度耗尽也要先看一眼"是不是刚好退出了"：到点与退出同拍时，退出说了算。
      if (ms <= 0) {
        // `exited` 永远不会 resolve 成 null，所以 ?? 只兜住"让出一轮后还没退出"。
        return (await Promise.race([exited, yieldTurn().then(() => null)])) ?? { exited: false, ready: false };
      }
      spent += ms;
      const slept = await Promise.race([exited, sleep(ms).then(() => null)]);
      if (slept !== null) return slept;
      // 注入的 sleep 若立即返回，这里每轮都让出一次：子进程的 exit 只在 I/O 阶段派发。
      await yieldTurn();
    }
  };
  return run();
}

/**
 * L1 → L5 的完整启动序列（§4.3）。
 *
 * @returns {Promise<
 *   | { ok: true, mode: 'attach', hello: object, pid: number }
 *   | { ok: true, mode: 'spawn', takeover: boolean, child: object, pid: number, url: string, hello: object }
 *   | { ok: false, error: { code: string, message: string, details?: object } }
 * >}
 */
export async function acquireInstance({
  pipe,
  lockFile,
  now = Date.now,
  hello = helloOnPipe,
  probeHealth = probeHostHealth,
  readLock,
  isProcessAlive = defaultIsProcessAlive,
  spawn,
  shellMode = 'auto',
  cwd,
  settle: settleOverride,
  mustRegister = false,
  sleep = sleepOf,
  warn = () => {},
} = {}) {
  if (typeof pipe !== 'string' || pipe === '') throw new TypeError('acquireInstance needs the pipe path');
  if (typeof lockFile !== 'string' || lockFile === '') throw new TypeError('acquireInstance needs the lock file path');
  if (typeof spawn !== 'function') throw new TypeError('acquireInstance needs a spawn function');
  const attach = (answer, extra = {}) => ({ ok: true, mode: 'attach', hello: answer, pid: answer.pid, ...extra });

  const probe = await probeInstance({ pipe, lockFile, hello, probeHealth, readLock, sleep, isProcessAlive });
  if (probe.outcome === 'attach') {
    return attach(probe.hello, {
      state: probe.hello.state,
      ...(probe.viaLockPipe === undefined ? {} : { viaLockPipe: probe.viaLockPipe }),
    });
  }
  if (probe.outcome === 'rejected') {
    return failure(probe.code, probe.message, { details: probe.details });
  }
  if (probe.outcome === 'alive') {
    return failure('host/already-running', alreadyRunningCopy(probe.reason), {
      details: probe.details ?? { reason: probe.reason },
    });
  }

  // 接管：先删尸检线索再 spawn——留着旧线索，下一个启动器会把我们判成已死主人。
  if (probe.clues !== undefined) {
    try {
      await rm(lockFile, { force: true });
    } catch (error) {
      warn(`[host] host.lock.json 删除失败 ${lockFile}${error?.code ? ` (${error.code})` : ''}`);
    }
  }

  /**
   * L4 就绪探针（`settleProcess` 每轮问一次）：管道 hello 说 running，且 `/health` 同 pid、
   * protocol 相同、发现文件在（`mustRegister`）。`null` = 还没好，继续等。
   */
  const probeReady = async () => {
    const answer = await hello(pipe);
    if (answer === null || answer === undefined || answer.state !== 'running') return null;
    const discoveryFile = typeof answer.discoveryFile === 'string' && answer.discoveryFile !== ''
      ? answer.discoveryFile
      : undefined;
    const discovery = discoveryFile === undefined
      ? null
      : await readDiscovery(discoveryFile, { attempts: 1, sleep });
    const checked = await waitForHost({
      url: discovery?.url ?? '',
      hello: answer,
      discoveryFile,
      probeHealth,
      sleep,
      mustRegister,
    });
    if (checked.ok !== true) return null;
    return { hello: answer, url: discovery?.url ?? checked.discovery?.url ?? null, discoveryFile };
  };

  const child = spawn({ shellMode, cwd });
  // 订阅在 spawn 返回后、任何 await 之前同步挂上：子进程可能在任何时刻退出，晚一步就丢事件。
  // 这是**唯一**一份订阅——settle 只拿它，`watch` 也交出它，生产路径上没有第二份。
  const watched = watchChild(child);
  try {
    const deadline = now() + TIMEOUTS.HOST_START_MS;
    const settled = await (settleOverride ?? settleProcess)({
      child,
      watched,
      watch: () => watched,
      deadline,
      now,
      sleep,
      // 只给生产路径装探针：注入 settle 的用例自己定义就绪语义，别打乱它们的 hello 序列。
      ...(settleOverride === undefined ? { probe: probeReady } : {}),
    });
    return finishSpawn({ pipe, probe, child, watched, settled, deadline, now, sleep, hello, probeHealth, mustRegister });
  } catch (error) {
    // 启动器半路抛错（注入的 settle/sleep/hello 出错）：子进程不能留成孤儿占住锁。
    killIfAlive(child);
    throw error;
  }
}

/** 启动器已 spawn 出子进程之后的那一段：exit 2/1/信号 → 回 L1 或报错，否则 L4 等就绪。 */
async function finishSpawn({ pipe, probe, child, watched, settled, deadline, now, sleep, hello, probeHealth, mustRegister }) {
  const attach = (answer, extra = {}) => ({ ok: true, mode: 'attach', hello: answer, pid: answer.pid, ...extra });
  const exitCode = exitCodeOf(settled);
  if (settled.exited === true) {
    // 失败分支不再留子进程：能走到这里说明它已经退出，但注入的 settle 可能只是"声称"退出；
    // 只对还在跑的 ChildProcess 补一刀 kill，不影响真退出码与 stderr 尾行。
    if (exitCode !== 2) killIfAlive(child);
  }

  // L2 之后管道上仍可能是同一台主机（比如别人刚把服务起来）：exit 2 之前和之后都要看。
  if (exitCode === 2) {
    // 另一实例抢到了锁：它随后会把管道监听起来，我们回 L1 核验版本/状态//health 后再附着，绝不 spawn 第二个。
    const probed = await invokeHello(hello, pipe);
    if (probed.ok !== true) {
      if (probed.kind === 'permission-denied') {
        const denied = permissionDeniedOutcome(pipe, probed);
        return failure(denied.code, denied.message, { details: denied.details });
      }
      return failure('host/not-running', '另一个实例拿到了锁，但它的管道没有应答');
    }
    const evaluated = await evaluateHelloAnswer({
      initialAnswer: probed.reply,
      targetPipe: pipe,
      hello,
      probeHealth,
      sleep,
    });
    if (evaluated.outcome === 'rejected') {
      return failure(evaluated.code, evaluated.message, { details: evaluated.details });
    }
    if (evaluated.outcome !== 'attach') {
      return failure('host/already-running', alreadyRunningCopy(evaluated.reason), {
        details: evaluated.details ?? { reason: evaluated.reason },
      });
    }
    if (evaluated.hello?.state !== 'running') {
      return failure('host/already-running', alreadyRunningCopy('not-running'), {
        details: {
          reason: 'not-running',
          state: evaluated.hello?.state ?? null,
          pid: Number.isInteger(evaluated.hello?.pid) ? evaluated.hello.pid : null,
          pipe,
        },
      });
    }
    return attach(evaluated.hello, { attachedAfterExit2: true, takeover: probe.outcome === 'takeover' });
  }
  if (exitCode === 1) {
    return failure('host/start-failed', stubCopy(watched.tail, '主机进程初始化失败（exit 1）'), {
      details: { reason: 'exit-1', exitCode: 1 },
    });
  }
  if (settled.exited === true && exitCode !== null) {
    return failure('host/start-failed', stubCopy(watched.tail, `主机进程意外退出（exit ${exitCode}）`), {
      details: { reason: 'exit', exitCode },
    });
  }
  if (settled.exited === true) {
    // 被信号杀掉或 spawn 失败（`error` 事件）：没有退出码，也绝不能当成就绪去轮询。
    return failure('host/start-failed', stubCopy(watched.tail, '主机进程没有正常退出（无退出码）'), {
      details: { reason: 'signal' },
    });
  }

  // L4：就绪由「管道 hello 说 running + /health 三证」说了算，不是"子进程还在"。
  let ready = null;
  if (settled.ready === true && settled.hello !== undefined) {
    const checked = await waitForHost({
      url: settled.url,
      hello: settled.hello,
      discoveryFile: settled.discoveryFile,
      probeHealth,
      sleep,
      mustRegister,
    });
    if (checked.ok === true) ready = checked;
  }
  while (ready === null && now() < deadline) {
    // 假 sleep 立即返回时也要让出事件循环：子进程的 exit 事件只在 I/O 阶段派发。
    await yieldTurn();
    const answer = await hello(pipe);
    if (answer !== null && answer !== undefined && answer.state === 'running') {
      const discoveryFile = answer.discoveryFile ?? settled.discoveryFile;
      // L5：`/health` 的地址只在发现文件里，hello 里没有 url。spawn 分支必须先把通告读出来
      // 再探活，否则拿空 url 去问，三证永远过不了（管道也就永远等不到 ready）。
      let url = settled.url;
      if ((url === undefined || url === '') && typeof discoveryFile === 'string') {
        url = (await readDiscovery(discoveryFile, { attempts: 1, sleep }))?.url;
      }
      const checked = await waitForHost({
        url: url ?? '',
        hello: answer,
        discoveryFile,
        probeHealth,
        sleep,
        mustRegister,
      });
      if (checked.ok === true) ready = checked;
    }
    if (ready === null && now() < deadline) {
      await sleep(Math.min(TIMEOUTS.HOST_READY_POLL_MS, Math.max(0, deadline - now())));
    }
  }
  if (ready === null) {
    return failure('host/start-timeout', `主机 ${TIMEOUTS.HOST_START_MS / 1000}s 内没有就绪`, {
      details: { reason: 'timeout' },
    });
  }
  return {
    ok: true,
    mode: 'spawn',
    takeover: probe.outcome === 'takeover',
    child,
    pid: ready.hello.pid,
    url: ready.discovery?.url ?? settled.url ?? null,
    hello: ready.hello,
    discovery: ready.discovery ?? null,
  };
}

/**
 * 启动失败时补一刀：真 `ChildProcess` 还活着（`exitCode === null`、没有 `killed`）才 kill。
 *
 * 只用于"已经判成失败"的收尾与启动器自身抛错的兜底；退出码与 stderr 尾行都已经从订阅里取到，
 * kill 不会改变它们（`watchChild` 的 `record` 只认第一次）。
 */
function killIfAlive(child) {
  if (typeof child?.kill !== 'function') return;
  if (child.exitCode !== null || child.signalCode !== null || child.killed === true) return;
  try {
    child.kill();
  } catch {
    // 它本来就已经死了：没有可补救的。
  }
}

/**
 * stderr 尾行：P12 要显示 code + 这一行（§4.6 `host/start-failed`）。
 *
 * `tail` 来自 `watchChild` 用 `stderr.on('data')` 攒下来的最后一行；没有 stderr 就只给标题。
 */
function stubCopy(tail, headline) {
  return tail === undefined ? headline : `${headline}：${tail}`;
}

function alreadyRunningCopy(reason) {
  return {
    'lock-file-unreadable': '另一个实例正在启动：host.lock.json 读不出来，接管前提不满足',
    'health-pid-mismatch': '管道与 /health 报的主机不是同一个（pid 不匹配），不启动第二个',
    'owner-alive': '另一个实例正在运行',
    'not-running': '另一个实例尚未进入运行状态',
  }[reason] ?? '另一个实例正在运行';
}

/** 写 `host.lock.json`（`{v:1, pid, pipe, discoveryFile, startedAt}`，0600）。 */
export function writeLockFile(lockFile, { pid, pipe, discoveryFile, startedAt }) {
  return writeFileAtomically({
    path: lockFile,
    text: JSON.stringify({ v: 1, pid, pipe, discoveryFile, startedAt }),
    directoryMode: 0o700,
    fileMode: 0o600,
  });
}

export { discoveryFileName };
