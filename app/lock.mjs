import { spawn as nodeSpawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failure } from '../host/operation-result.js';
import { PROTOCOL_VERSION, TIMEOUTS } from '../host/protocol.js';
import { discoveryFileName, isProcessAlive, probeHostHealth, writeFileAtomically } from './announce.mjs';
import { waitForHost } from './launch.mjs';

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

const sleepOf = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

/**
 * 连一次管道、发一条 hello、等一行回应。任何失败（没有管道、连不上、超时、回的不是 hello）
 * 都返回 null——对启动器来说它们只有一种含义："这道门没人应"。
 *
 * @returns {Promise<object | null>} 回应对象，或 null
 */
export async function helloOnPipe(pipePath, {
  connectTimeoutMs = TIMEOUTS.PIPE_CONNECT_MS,
  helloTimeoutMs = TIMEOUTS.PIPE_HELLO_MS,
} = {}) {
  const socket = createConnection(pipePath);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('connect timeout')), connectTimeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    const line = await new Promise((resolve, reject) => {
      let buffered = '';
      const timer = setTimeout(() => resolve(''), helloTimeoutMs);
      socket.on('data', (chunk) => {
        buffered += chunk.toString('utf8');
        const at = buffered.indexOf('\n');
        if (at < 0) return;
        clearTimeout(timer);
        resolve(buffered.slice(0, at));
      });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    if (line === '') return null;
    const reply = JSON.parse(line);
    // 只认 en-US 之外的 v1 hello：别的形状不是我们的管道主人（可能是别人的管道被复用了）。
    return reply?.v === 1 && reply?.op === 'hello' && reply?.ok === true ? reply : null;
  } catch {
    return null;
  } finally {
    socket.destroy();
  }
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
async function ownerIsDead(clues, probeHealth) {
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

/**
 * L1 → L2：门有没有人应；没人应的话主人死没死。
 *
 * @returns {Promise<{ outcome: 'attach', hello: object } | { outcome: 'takeover', clues: object | undefined }
 *   | { outcome: 'alive', reason: string }>}
 */
export async function probeInstance({ pipe, lockFile, hello, probeHealth, readLock = readLockFile, retry = HELLO_RETRY_COUNT }) {
  for (let attempt = 0; attempt <= retry; attempt += 1) {
    if (attempt > 0) await sleepOf(HELLO_RETRY_GAP_MS);
    const answer = await hello(pipe);
    // 门有人应，但答的 pid 与 /health 矛盾（条件 2）：两条证据只可能一来一假，
    // /health 是端点自己报的、必须真在服务，所以取 /health。
    if (answer !== null && answer !== undefined && await contradicts(answer, probeHealth)) {
      return { outcome: 'alive', reason: 'health-pid-mismatch' };
    }
    if (answer !== null && answer !== undefined) return { outcome: 'attach', hello: answer };
  }
  const clues = await readLock(lockFile);
  // 条件 3：线索读不出来 = 不知道它是谁，不许按"死人"处理。
  if (clues.error !== undefined) return { outcome: 'alive', reason: 'lock-file-unreadable' };
  const verdict = await ownerIsDead(clues.value, probeHealth);
  if (verdict.dead) return { outcome: 'takeover', clues: clues.value, reason: verdict.reason };
  return { outcome: 'alive', reason: 'owner-alive' };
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
    startedAt,
    discoveryFile,
  };
}

/**
 * L3 的 spawn：detached、隐藏窗口、`cwd` = 安装目录，壳开关只有 `--shell=never|auto`。
 *
 * `cwd` 必须是安装目录：主机按相对路径找 `runtime/node.exe`、客户端资源与迁移文件，
 * 从启动器自己的工作目录拉起会让它们全部落到别处。
 */
export function buildHostSpawn({
  entry = fileURLToPath(new URL('./main.mjs', import.meta.url)),
  node = process.execPath,
  spawn = nodeSpawn,
} = {}) {
  return ({ shellMode, cwd = dirname(entry), env = process.env } = {}) => {
    if (shellMode !== 'never' && shellMode !== 'auto') {
      throw new TypeError('host spawn shell switch must be --shell=never|auto');
    }
    return spawn(node, [entry, `--shell=${shellMode}`], {
      cwd,
      env,
      detached: true,
      windowsHide: true,
      // 主机的 stdout/stderr 只用来报启动失败（exit 1 的尾行）；不让它继承启动器的终端。
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
}

/** 子进程退出码：默认的 `settle` 在子进程还会活的期间就订阅 `exited`，不丢退出事件。 */
function exitCodeOf(exit) {
  if (exit === null || typeof exit !== 'object') return null;
  return Number.isInteger(exit.code) ? exit.code : null;
}

/**
 * `settle` 的两种返回：提前退出 `{exited: true, code}`，或 60s 到点
 * `{exited: false, ready: false}`。
 *
 * 只认子进程的 `exited`：就绪由 L4 的管道 hello + `/health` 三证说了算，这里只回答
 * "我 spawn 的那个还在不在"（§4.3 "不许盲启动等超时"）。
 */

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
  spawn,
  shellMode = 'auto',
  cwd,
  settle,
  mustRegister = false,
  sleep = sleepOf,
  warn = () => {},
} = {}) {
  if (typeof pipe !== 'string' || pipe === '') throw new TypeError('acquireInstance needs the pipe path');
  if (typeof lockFile !== 'string' || lockFile === '') throw new TypeError('acquireInstance needs the lock file path');
  if (typeof spawn !== 'function') throw new TypeError('acquireInstance needs a spawn function');
  const attach = (answer, extra = {}) => ({ ok: true, mode: 'attach', hello: answer, pid: answer.pid, ...extra });

  let probe = await probeInstance({ pipe, lockFile, hello, probeHealth, readLock });
  if (probe.outcome === 'attach') return attach(probe.hello, { state: probe.hello.state });
  if (probe.outcome === 'alive') {
    return failure('host/already-running', alreadyRunningCopy(probe.reason), {
      details: { reason: probe.reason },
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
  const child = spawn({ shellMode, cwd });
  const deadline = now() + TIMEOUTS.HOST_START_MS;
  const settled = await (settle ?? settleProcess)({ child, deadline, now, sleep });
  const exitCode = exitCodeOf(settled);

  // L2 之后管道上仍可能是同一台主机（比如别人刚把服务起来）：exit 2 之前和之后都要看。
  if (exitCode === 2) {
    // 另一实例抢到了锁：它随后会把管道监听起来，我们回 L1 附着，绝不 spawn 第二个。
    const answer = await hello(pipe);
    if (answer !== null && answer !== undefined) {
      return attach(answer, { attachedAfterExit2: true, takeover: probe.outcome === 'takeover' });
    }
    return failure('host/not-running', '另一个实例拿到了锁，但它的管道没有应答');
  }
  if (exitCode === 1) {
    return failure('host/start-failed', stubCopy(child, '主机进程初始化失败（exit 1）'), {
      details: { reason: 'exit-1', exitCode: 1 },
    });
  }
  if (settled.exited === true && exitCode !== null) {
    return failure('host/start-failed', stubCopy(child, `主机进程意外退出（exit ${exitCode}）`), {
      details: { reason: 'exit', exitCode },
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
    await sleep(Math.max(0, Math.min(TIMEOUTS.HOST_READY_POLL_MS, deadline - now())));
    const answer = await hello(pipe);
    if (answer === null || answer === undefined || answer.state !== 'running') continue;
    const checked = await waitForHost({
      url: settled.url ?? '',
      hello: answer,
      discoveryFile: answer.discoveryFile ?? settled.discoveryFile,
      probeHealth,
      sleep,
      mustRegister,
    });
    if (checked.ok === true) ready = checked;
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
 * 等我们的子进程：要么提前退出（exit 1 / exit 2），要么 60s 到点。退出判断只认
 * `exited` 这个 Promise，不在进程还活着时去轮询任何东西（§4.3 "不许盲启动等超时"：
 * 就绪由 L4 的管道 hello + /health 说了算，这里只负责"我的子进程还在不在"）。
 */
async function settleProcess({ child, deadline, now, sleep }) {
  let exit = null;
  const exited = (child?.exited instanceof Promise ? child.exited : Promise.resolve(null))
    .then((value) => { exit = value; return value; });
  // 预算只由真实的 sleep 耗尽：搭了假 sleep 的测试里它是立即返回的，不能靠循环次数兜底。
  let remaining = deadline - now();
  while (remaining > 0) {
    const slept = sleep(Math.min(TIMEOUTS.HOST_READY_POLL_MS, remaining))
      .then(() => deadline - now());
    const raced = await Promise.race([exited.then(() => 0), slept]);
    if (raced === 0) return { exited: true, ready: false, code: exitCodeOf(exit) };
    remaining = raced;
  }
  return { exited: false, ready: false };
}

/** stderr 尾行：P12 要显示 code + 这一行（§4.6 `host/start-failed`）。 */
function stubCopy(child, headline) {
  const tail = typeof child?.stderr?.text === 'string'
    ? child.stderr.text.trim().split(/\r?\n/).filter((line) => line !== '').at(-1)
    : undefined;
  return tail === undefined ? headline : `${headline}：${tail}`;
}

function alreadyRunningCopy(reason) {
  return {
    'lock-file-unreadable': '另一个实例正在启动：host.lock.json 读不出来，接管前提不满足',
    'health-pid-mismatch': '管道与 /health 报的主机不是同一个（pid 不匹配），不启动第二个',
    'owner-alive': '另一个实例正在运行',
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
