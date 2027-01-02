import { randomBytes } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import { basename as pathBasename, dirname as pathDirname, join, resolve, win32 as win32Path } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_AUDIT_FILENAME, HostAuditLog } from '../host/host-audit.js';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry as DefaultClientRegistry } from '../host/client-registry.js';
import { ROOT_SHELL_IDENTITY } from '../host/client-identity.js';
import { createHostServer, hostVersion } from '../host/host-server.js';
import { createHostLiveness, defaultIsProcessAlive, IDLE_KEEP_ALIVE_MS, protectedWorkOf } from '../host/host-liveness.js';
import { createHostServices } from './services.mjs';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';
import { failure } from '../host/operation-result.js';
import { HostEvents } from '../host/host-events.js';
import { observeSessionsWithDebug } from '../host/session-observation.js';
import { ACTION_NAMES, DEV_SESSION_MODEL_VERSION, PROTOCOL_VERSION, TIMEOUTS } from '../host/protocol.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { LEASE_FILE, resolveLogArchiveDirectory } from '../host/log-archive.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { acquireP5MaintenanceLock, p5MaintenanceStatus, resolveSshDataDirectory } from '../host/ssh-storage.js';
import { createWindowShow } from './window-show.mjs';
import { discoveryFileName, resolveHostDirectory, resolveLockPaths, resolveUserHome, writeFileAtomically } from './announce.mjs';
import { acquireInstance, buildHostSpawn, helloPayload, writeLockFile } from './lock.mjs';
import { migrateLauncherPrefs, migrateStorageRoot } from './migrate.mjs';
import { resolveStorageRoot } from '../host/storage-paths.js';
import { updateActivityPaths } from '../host/update-activity-lease.js';

/**
 * 组合根骨架（U5）：只 `new` 锁 / 服务器占位 / 注册表 / 审计占位，服务先留空。
 *
 * 启动顺序写死：先跑 `app/migrate.mjs`（迁移没跑完就对外服务，读到的会是迁移一半的档案），
 * 再拿锁、写发现文件与 `host.lock.json`、起 HTTP（U10 接），最后置 `running`。
 * 关闭只有人能触发（§4.3 S2）：只认 dispatcher 验证后的 `capabilities.shutdownHost`
 * （root + shell），不认请求体自报的 `client.kind`。
 */

/** 到点仍未收尾时的退出原因（§4.3 S4，写死）。 */
export const SHUTDOWN_TIMEOUT_CODE = 'shutdown-timeout';

/** §4.3 S4 那一行审计的形状（`outcome:'abandoned'`，带 `sessionId` 与 `code:null`）。 */
function abandonedRow(entry, at) {
  return {
    at,
    sessionId: entry.id,
    sessionType: entry.role,
    project: entry.meta?.projectKey ?? null,
    action: 'host.shutdown',
    outcome: 'abandoned',
    code: null,
  };
}

/** 会话在注册表里的打开时刻；读不到就排到最后（它不该挡住更早的会话）。 */
function openedAtOf(entry) {
  const info = typeof entry.session?.getInfo === 'function' ? entry.session.getInfo() : null;
  const value = info?.openedAt ?? entry.meta?.openedAt;
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

/** 到点的标记：`withBudget` 在预算耗尽时返回它，与"关闭成功返回 undefined"区分开。 */
const TIMED_OUT = Symbol('shutdown-timeout');

/**
 * S3：按 `openedAt` **逆序**关会话，上限是 S4 的 60s。
 *
 * 单会话失败只记 warn + `failed++`，不阻断后面的会话。到点仍未关完的不再重试，也**不改
 * 任何会话的公开状态**——它们原样留在注册表里，数目由最后一次 E2 给出（M10/N11）。
 *
 * 进度一律经 `publish(progress)` 发：调用方（`createHostShutdown`）保证整条 E2 序列共用
 * 一个进度对象，`done` 因此跨 S2/S3 单调不减。
 *
 * 时间口径：每个会话的预算在**它轮到时、让出事件循环之前**读一次（`deadline - now()`），之后
 * 不再重读。假时钟是给 `sleep` 用的，不是让 `now()` 自己跳；先读后让，跳钟的假 sleep 就不会
 * 把还有时间、close 也正常返回的会话判成超时。
 */
export async function drainSessions({
  entries,
  registry,
  events,
  total,
  deadline,
  publish,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); }),
  warn = () => {},
}) {
  const progress = { done: 0, failed: 0 };
  const emit = () => events.publish('host.stopping', { done: progress.done, total, failed: progress.failed });
  const report = typeof publish === 'function' ? publish : emit;
  report({ ...progress });
  const queue = [...entries].sort((left, right) => openedAtOf(right) - openedAtOf(left));
  const abandoned = [];

  for (const entry of queue) {
    const budget = deadline - now();
    // 让出排在**读预算之后**：跳钟的假 sleep 一让就可能把 `now()` 推过 deadline，先让再读会把
    // "还有时间、close 也正常返回"的会话误判成超时。让出只为兄弟计时器（withBudget）排上号。
    await yieldTurn();
    if (budget <= 0) {
      abandoned.push(entry);
      continue;
    }
    // 每关一个会话发一条 E2：`done` 数的是"尝试过的会话"（成功 + 失败），未关的不计。
    progress.done += 1;
    const outcome = await withBudget(budget, () => (
      typeof entry.session?.close === 'function' ? entry.session.close() : entry.session?.dispose?.()
    ), sleep);
    if (outcome !== TIMED_OUT) {
      // 成功与失败都算"尝试过"：失败只记 warn + failed++，不阻断后面的会话。
      if (outcome !== undefined) {
        progress.failed += 1;
        warn(`[host] 关闭会话 ${entry.id} 失败：${outcome?.code ?? outcome?.message ?? outcome}`);
      }
      registry.remove(entry.id);
      report({ ...progress });
    } else {
      // 到点：这个会话没关成，也不出现在 done 里（最后一次 E2 给的 done/total 已在超时路径里发过）。
      progress.done -= 1;
      abandoned.push(entry);
    }
  }

  // 最后一次 E2 必须报出未关数（E2 是唯一出口，不另发明事件）。
  if (abandoned.length > 0 || progress.failed > 0) report({ ...progress });
  return { ...progress, abandoned };
}

/**
 * 在 `budget` 毫秒内等一次关闭：成功返回 `undefined`，失败返回抛出的那个错误，到点返回
 * `TIMED_OUT`。
 *
 * 这里刻意不用 `Promise.race([close(), sleep()])`：close 先完成时它的回调排在更早的微任务里，
 * `sleep` 的 then 后到会用"到点"覆盖掉结果；反过来先建 sleep 又会把一次同拍就能完成的
 * close 判成超时。计时器（同一个 `sleep`，测试里是假钟）只有真的耗掉预算才算数，
 * 关闭完成的结果由 `finish` 统一发，谁先谁赢，平手算关闭。
 */
function withBudget(budget, work, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); })) {
  let resolveFirst;
  const settle = new Promise((resolve) => { resolveFirst = resolve; });
  let done = false;
  const first = (outcome) => {
    if (done) return;
    done = true;
    resolveFirst(outcome);
  };
  // 关闭与计时同时起手，谁先给出结果算谁（平手算关闭）：先起手再起表，否则一个同拍就能
  // 完成的 close 会被排在更早微任务里的假 sleep 判成到点。
  Promise.resolve()
    .then(work)
    .then(() => first(undefined), (error) => first(error ?? TIMED_OUT));
  sleep(budget).then(() => first(TIMED_OUT));
  return settle;
}

/** 让出一个宏任务：假 sleep 不做这事，计时器就永远轮不到。 */
function yieldTurn() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/**
 * S2–S4 的关闭状态机。
 *
 * `request()` 是 `host.shutdown` 的动作面；`run()` 做 S3/S4，把"先发 `host.stopped` 再关
 * socket"留给调用方——顺序反了壳就收不到 E3（F9 步 5）。
 */
export function createHostShutdown({
  registry,
  scope = GLOBAL_SCOPE,
  events,
  now = Date.now,
  warn = () => {},
  recordAbandoned = () => {},
}) {
  let stopping = false;
  const entriesOf = () => registry.entries({ scope });
  const begin = () => {
    stopping = true;
    return { reason: null, total: entriesOf().length, promise: null };
  };
  let current = null;
  let publishing = null;

  /**
   * 关闭期的 E2 序列必须是一条：S2 的 `{done:0,total}` 和 S3 的每一条共用同一个进度对象，
   * 否则 `done` 会从 1 跳回 0（壳的进度条倒退）。所以第一个停止事件之后的每条 E2 都从
   * 这里的 `progress` 发，`begin` 只把 total 定下来。
   */
  const publish = () => {
    publishing ??= { done: 0, failed: 0 };
    events.publish('host.stopping', { done: publishing.done, total: current.total, failed: publishing.failed });
  };

  /** §4.4 A `host.shutdown`：`{accepted:true, total:N}`，重复调用 `alreadyStopping`。 */
  async function request(caller = {}, { reason } = {}) {
    // §4.3 S2 + F9 + F1：只有人能关主机。判据是验证后的能力（root shell），不是自报 kind。
    if (caller?.capabilities?.shutdownHost !== true) {
      if (stopping) return failure('host/shutting-down', '主机正在关闭');
      return failure('host/human-only', '只有人能关闭主机');
    }
    if (stopping) return { ok: true, value: { accepted: true, total: entriesOf().length, alreadyStopping: true } };
    current = begin();
    current.reason = reason;
    // S2：先发 `host.stopping{total}`（done=0），客户端立刻看到进度。
    publish();
    return { ok: true, value: { accepted: true, total: current.total } };
  }

  /** S3/S4：跑完整个关闭；并发只有第一次生效（共用同一个 promise）。 */
  function run({ reason, sleep } = {}) {
    if (current === null) {
      current = begin();
      current.reason = reason;
      publish();
    }
    current.promise ??= perform(current, sleep);
    return current.promise;
  }

  async function perform(state, sleep) {
    const deadline = now() + TIMEOUTS.HOST_SHUTDOWN_MS;
    const result = await drainSessions({
      entries: entriesOf(),
      registry,
      events,
      total: state.total,
      deadline,
      now,
      // 进度序列只有一条：S2 发过的那条 `done:0` 与这里每一条共用同一个计数器。
      publish: (progress) => {
        publishing = progress;
        publish();
      },
      // 被测逻辑靠 sleep 认"过了多久"：测试推进假钟时，sleep 结束就该看到新时刻；
      // 真实时钟下两者本来就是同一个时间源。
      ...(sleep === undefined ? {} : { sleep }),
      warn,
    });

    // 到点仍未收尾（M10/N11）：只认"还有会话没关完"，不拿时间兜底——会话全关完但刚好
    // 贴着上限结束，不是超时。
    const timedOut = result.abandoned.length > 0;
    if (timedOut) {
      // 契约要求那一行一定落盘：等完审计再发 E3，进程在 S4 的 exit 0 之前不会漏掉它。
      for (const entry of result.abandoned) await recordAbandoned(abandonedRow(entry, now()));
    }
    // S4：先发 host.stopped，进程仍 exit 0（超时也是 0）。
    const reason = stoppedReasonOf(normalizeReason(state.reason), timedOut);
    events.publish('host.stopped', { reason });
    return { reason, exitCode: 0, done: result.done, failed: result.failed, abandoned: result.abandoned.length };
  }

  return {
    get stopping() { return stopping; },
    /** `stopping` 期间必须拒绝新的 open（§4.3 S2）。 */
    get acceptsWrites() { return !stopping; },
    request,
    run,
  };
}

function normalizeReason(reason) {
  return typeof reason === 'string' && reason.trim() !== '' ? reason.trim().slice(0, 200) : 'user';
}

/** E3 的 `reason` 只有三个值（§4.5 E3）；人给的原因只进审计，不穿透到事件。 */
function stoppedReasonOf(reason, timedOut) {
  if (timedOut) return SHUTDOWN_TIMEOUT_CODE;
  return reason === 'fatal' ? 'fatal' : 'shutdown';
}

/**
 * 发现文件（§3.7）：`host-<pid>-<token8>.json`，0600、目录 0700、原子写。
 *
 * 这是 root token **唯一**的出口；hello 回应里永远没有它。
 */
export function createAnnouncement({ directory, token, lock, now = Date.now }) {
  const file = join(directory, discoveryFileName(process.pid, token));
  let published = null;
  return {
    file,
    async publish({ url }) {
      published = {
        v: 1,
        pid: process.pid,
        url,
        token,
        startedAt: now(),
        protocol: PROTOCOL_VERSION,
        devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
        lock,
      };
      await writeFileAtomically({
        path: file,
        text: JSON.stringify(published),
        directoryMode: 0o700,
        fileMode: 0o600,
      });
      return published;
    },
    async clear() {
      if (published === null) return;
      // 只删自己那份：token 与 pid 都对得上才删（半截文件可能是别人正在原子替换的产物）。
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8'));
        if (parsed?.token !== token || parsed?.pid !== process.pid) return;
      } catch {
        return;
      }
      await rm(file, { force: true });
    },
  };
}

/** S4 的"清租约"：只认本进程 pid 的 `.writing`，别人的和删不掉的都不动。 */
async function clearOwnLeases(logsDir) {
  let projects;
  try {
    projects = await readdir(logsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let sessions;
    try {
      sessions = await readdir(join(logsDir, project.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const lease = join(logsDir, project.name, session.name, LEASE_FILE);
      try {
        const parsed = JSON.parse(await readFile(lease, 'utf8'));
        if (parsed?.pid !== process.pid) continue;
        await rm(lease, { force: true });
      } catch {
        // 没有租约 / 半截 / 别人的：都不动。
      }
    }
  }
}

/**
 * S4 那一行审计：写进 `host-audit.json`（U11 的字段与环形 2000 条都在 `host/host-audit.js`，
 * 存储仍由组合根注入 `JsonFileDocumentStore`，0600 + 原子写）。调用方 `await` 它——契约要求
 * 这行在进程 exit 0 之前一定落盘；写失败只告警，不把"已经发生的关闭"变成失败。
 */
async function recordAudit(dataDir, row, now, warn) {
  try {
    const log = new HostAuditLog({
      documentStore: new JsonFileDocumentStore({ path: join(dataDir, HOST_AUDIT_FILENAME) }),
      now,
    });
    await log.record({
      client: { kind: 'shell', pid: process.pid },
      sessionId: row.sessionId,
      sessionType: row.sessionType,
      ...row.project === null ? {} : { project: row.project },
      action: row.action,
      outcome: row.outcome,
      code: row.code,
    });
  } catch (error) {
    warn(`[host] 审计写入失败：${error?.code ?? error?.message ?? error}`);
  }
}

/**
 * 管道监听（§4.1）：只回答 hello，本身没有可访问地址。`url` 由组合根把 HTTP 终点传进来
 * ——发现文件里的 `url` 必须是 `/health`、`/rpc` 打得通的地址（L4/L5），而管道名做不到。
 */
async function defaultListen({ pipe, url = null, hello }) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      const at = buffered.indexOf('\n');
      if (at < 0) return;
      const request = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      let parsed = null;
      try {
        parsed = JSON.parse(request);
      } catch {
        return;
      }
      if (parsed?.v !== 1 || parsed?.op !== 'hello') return;
      socket.write(`${JSON.stringify(hello())}\n`);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, resolve);
  });
  return {
    url,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

/**
 * 产品布局的壳可执行文件：`app/` 的兄弟目录（安装根/payload 根）下的 `明窗.exe`。
 * 正式包把 app/、host/、mcp/、runtime/ 与 明窗.exe 平铺在 payload 根，主机由
 * `runtime/node.exe app/main.mjs` 拉起，所以 `import.meta.url` 的上一级就是安装根。
 */
export const PRODUCT_SHELL_EXECUTABLE = fileURLToPath(new URL('../明窗.exe', import.meta.url));

/** 优先显式 `SKYLIGHT_SHELL_EXECUTABLE`，其次安装根的 `明窗.exe`；都不存在则返回空串。 */
export function productShellExecutable({
  exists = existsSync,
  candidate = PRODUCT_SHELL_EXECUTABLE,
  env = process.env,
} = {}) {
  const configured = typeof env?.SKYLIGHT_SHELL_EXECUTABLE === 'string'
    ? env.SKYLIGHT_SHELL_EXECUTABLE.trim()
    : '';
  if (configured !== '') {
    try {
      if (exists(configured)) return configured;
    } catch {
      // 忽略异常，继续检查默认安装根。
    }
  }
  try {
    return exists(candidate) ? candidate : '';
  } catch {
    return '';
  }
}

/**
 * 主机侧「拉起一个壳进程」（§4.3 M7、§4.4 A `host.window.show`）。
 *
 * 认产品布局：直接 spawn 安装根下的 `明窗.exe`（或显式 `SKYLIGHT_SHELL_EXECUTABLE`，
 * Rune GUI 子系统，无控制台）。找不到就抛错，由调用方报 `host/shell-failed`。
 */
export async function spawnShellProcess({
  bootstrap,
  spawn = nodeSpawn,
  env = process.env,
  exists = existsSync,
} = {}) {
  const command = productShellExecutable({ exists, env });
  if (command === '') {
    throw new Error('找不到壳可执行文件：安装根下没有 明窗.exe');
  }
  const deliver = bootstrap && command === PRODUCT_SHELL_EXECUTABLE;
  const child = spawn(command, deliver ? ['--ui-session'] : [], {
    env: { ...env },
    detached: true,
    // 壳有自己的窗口与日志：不让它继承主机的 stdio（detached 后主机退出也不拖住壳）。
    stdio: deliver ? ['pipe', 'ignore', 'ignore'] : 'ignore',
    // 明窗.exe 是 GUI 子系统；windowsHide 再兜一层，确保没有控制台闪窗。
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  if (deliver) {
    try {
      const data = bootstrap(child);
      await new Promise((resolve, reject) => {
        child.stdin.once('error', reject);
        child.stdin.end(JSON.stringify(data), resolve);
      });
    } catch (error) {
      child.kill();
      throw error;
    }
  }
  child.unref?.();
  return child;
}

/** 空壳状态：`http.bindings` 还没接好时（启动早期）`host.window.show` 读到的值。 */
const NO_SHELL_STATE = Object.freeze({ attached: false, pid: null, windowOpen: false });

/**
 * `/events` 首帧 `sessions.reset` 的投影来源——与 `sessions.list` 同一份
 * `listSessions({scope})`，另补 `active`（活动会话是组合根的表，服务上没有）。
 *
 * `scope` 由订阅方的令牌给出（root → global；项目级令牌只能是绑定项目），这里不改写、
 * 不放宽。服务还没装配时（启动早期）如实回空，不猜一个默认项目。
 */
function eventsSnapshotOf(host, scope) {
  const resolved = scope !== null && typeof scope === 'object' && (scope.level === 'global' || scope.level === 'project')
    ? scope
    : GLOBAL_SCOPE;
  const service = host.serial;
  let sessions = [];
  try {
    const listed = typeof service?.listSessions === 'function' ? service.listSessions({ scope: resolved }) : [];
    sessions = Array.isArray(listed) ? listed : [];
  } catch {
    // 首帧不因一次读失败而丢掉整条订阅：空投影比把 /events 直接打断更接近事实。
    sessions = [];
  }
  // 观测数据源：debug-tool-service 的只读会话状态与 sessions.list 共用同一份投影；
  // 服务未装配或旧替身没有该方法时保持 null，旧首帧三键形状不变。
  let debugSessions = null;
  try {
    const observed = observeSessionsWithDebug(sessions, host.services?.debugTools, resolved);
    sessions = observed.sessions;
    debugSessions = observed.debugSessions;
  } catch {
    debugSessions = null;
  }
  const active = typeof service?.activeSessions?.current === 'function' ? service.activeSessions.current(resolved) : null;
  return {
    sessions: active === null || active === undefined
      ? sessions
      : sessions.map((entry) => (entry?.id === active ? { ...entry, active: true } : entry)),
    ...debugSessions === null ? {} : { debugSessions },
    projectKey: resolved.level === 'project' ? resolved.projectKey : null,
  };
}

/**
 * 组合根。
 *
 * 所有可换的东西都从参数进来（迁移、拿锁、管道监听、时钟、spawn），所以测试里一次打桩都不
 * 需要改被测逻辑本身。
 *
 * @returns {Promise<object>} 运行期句柄；`acquireError` 有值时 `state === 'error'`。
 */
export async function createMainHost({
  /** 锁/发现目录；缺省按 `env`/`platform`/`home` 解析（与 `SKYLIGHT_HOME` 一致）。 */
  directory,
  env = process.env,
  home,
  platform = process.platform,
  dataDir,
  logsDir,
  shellMode = 'never',
  /** 测试/并行隔离用的实例后缀；空 = 契约默认管道名（生产行为不变）。 */
  instance = '',
  token = randomBytes(32).toString('base64url'),
  now = Date.now,
  migrate = null,
  /** 改名 Skylight：旧 `dsh-serial-log/launcher.json` → `skylight-cli/launcher.json`；测试可传 null 关闭。 */
  launcherMigration = migrateLauncherPrefs,
  /** 存储根迁出 .dsh：旧 `~/.dsh/storages/io-workbench/{ssh,logs}` → Skylight 存储根；测试可传 null 关闭。 */
  storageMigration = migrateStorageRoot,
  acquire,
  spawn,
  spawnShell = spawnShellProcess,
  listen = defaultListen,
  /** 动作面的 HTTP 服务器（U10）：缺省 `createHostServer`，测试可换桩。 */
  createServer,
  /** 真实服务装配（`app/services.mjs`）：缺省就是生产装配，测试可整体替换成替身。 */
  services = createHostServices,
  probeHealth,
  readLock,
  isProcessAlive,
  hello,
  /** 空闲保活（毫秒）：无客户端且无活跃任务时 Host 等待多久自行退出；默认 45s（30–60s 区间）。 */
  idleKeepAliveMs = IDLE_KEEP_ALIVE_MS,
  /** 测试可注入的 service 构造边界参数（生产不传；不替换默认 createHostServices）。 */
  debugServiceOptions = null,
  warn = (message) => console.warn(message),
} = {}) {
  if (shellMode !== 'never' && shellMode !== 'auto') {
    throw new TypeError('app/main.mjs only knows --shell=never|auto');
  }
  const resolvedHome = home ?? resolveUserHome({ env, platform, fallback: homedir });
  const resolvedDirectory = directory ?? resolveHostDirectory({ env, platform, home: resolvedHome });
  // 隔离护栏（第五批，评审问题①）：必须在任何迁移/建目录/拿锁之前拒绝，否则已经写了
  // 隔离外的东西再退出就晚了。instance 为空时行为与之前完全一致。
  const isolationRefusal = instanceIsolationRefusal({
    instance,
    directory: resolvedDirectory,
    env,
    platform,
    home: resolvedHome,
  });
  if (isolationRefusal !== null) {
    const error = new TypeError(isolationRefusal);
    error.code = 'EINSTANCE_ISOLATION';
    throw error;
  }
  const isolatedInstance = instance !== '';
  const resolvedDataDir = dataDir ?? resolveSshDataDirectory({ env, platform, home: resolvedHome });
  const resolvedLogsDir = logsDir ?? resolveLogArchiveDirectory({ env, platform, home: resolvedHome });
  const updateActivityRoot = dataDir === undefined
    ? resolveStorageRoot({ env, platform, home: resolvedHome })
    : (pathBasename(resolvedDataDir).toLowerCase() === 'ssh' ? pathDirname(resolvedDataDir) : resolvedDataDir);
  const updateActivity = updateActivityPaths(updateActivityRoot);
  // 按目录分别决定是否迁：显式传了 dataDir 就不碰 ssh 旧源，显式传了 logsDir 就不碰 logs 旧源
  // （测试显式注入临时目录时不能拿真实 ~/.dsh 去迁）。
  const migrateSsh = dataDir === undefined;
  const migrateLogs = logsDir === undefined;
  const paths = resolveLockPaths({ directory: resolvedDirectory, env, platform, home: resolvedHome, instance });
  // 令牌 → 作用域的唯一绑定表（§4.1 K3）：发现文件里那把是 root token，`/client/register` 换项目级令牌。
  const clients = new DefaultClientRegistry({ rootToken: token, now });
  const aliveProbe = isProcessAlive === undefined ? defaultIsProcessAlive : isProcessAlive;
  // 受保护任务里的"未收尾的有界操作"来自真实动作分派器的登记表；但读取占用快照
  // 和发起停止控制本身就是 `/rpc host.status` / `/rpc host.shutdown`，它们不能把
  // 自己的在飞操作算成受保护任务（否则快照永远不独占、`beginStop` 永远被自己拒绝）。
  const controlOperations = Object.freeze([ACTION_NAMES.HOST[0], ACTION_NAMES.HOST[1]]);
  const protectedWork = () => protectedWorkOf({
    sessions: host.services?.sessions,
    debug: host.services?.debugTools,
    operations: {
      stats: () => host.dispatcher?.operationStats?.({ excludeActions: controlOperations }) ?? { active: 0 },
    },
  });
  const liveness = createHostLiveness({ isProcessAlive: aliveProbe, now, idleKeepAliveMs });
  const host = {
    state: 'starting',
    pid: process.pid,
    startedAt: now(),
    protocol: PROTOCOL_VERSION,
    devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
    shellMode,
    token,
    paths,
    // 只 new：锁 → 注册表（会话）→ 注册表（令牌）→ 事件 → 动作面 → HTTP 服务器。
    // 服务留空占位（U9/U13 接），动作面先把 39 个名字与信封立起来。
    lock: null,
    announcementFile: null,
    // 唯一会话注册表与唯一 DevSessionIndex：组合根只造这一份，服务与关闭流程共用。
    registry: new SessionRegistry({ devSessionIndex: new DevSessionIndex() }),
    clients,
    liveness,
    events: new HostEvents({ now, snapshot: (scope) => eventsSnapshotOf(host, scope) }),
    dispatcher: null,
    serial: null,
    ssh: null,
    audit: { enabled: false },
    server: null,
    url: null,
    shutdown: null,
    /** `--shell=auto` ready 之后那一次 spawn 的结果（测试等它；生产不关心）。 */
    shellLaunch: null,
  };
  host.shutdown = createHostShutdown({
    registry: host.registry,
    scope: GLOBAL_SCOPE,
    events: host.events,
    now,
    warn,
    recordAbandoned: (row) => recordAudit(resolvedDataDir, row, now, warn),
  });

  /**
   * 主机报的壳三字段（`host.status.host.shell`）：`attached` 由 `/events` 的 `client=shell`
   * 连接数定，`pid`/`windowOpen` 由壳握手时自报。`http.bindings` 要到 ④ 才存在，这里用
   * 晚绑定的 getter，`host.window.show` 与 ready 后的自动 spawn 都读同一个来源。
   */
  let hostShellStatus = () => NO_SHELL_STATE;
  const readHostShellStatus = () => {
    try {
      return hostShellStatus() ?? NO_SHELL_STATE;
    } catch {
      return NO_SHELL_STATE;
    }
  };

  /**
   * `--shell=auto` 的起窗能力（§4.3 M7 / §4.4 A）：与壳内那份 `createWindowShow` 是**同一份**
   * 30s 去抖实现，不复制。契约的跳过条件是 `shell.attached=true` **或** `shell.windowOpen=true`，
   * 所以 `attached()` 把两个字段一起算上。
   *
   * `IO_WORKBENCH_SHELL_SPAWN=never` 只给自动化用：`npm test` 里的代理会真实拉起
   * `--shell=auto` 的主机，不关掉就会在跑测试的机器上开一个没人收的窗口。
   */
  const shellSpawnEnv = instance === '' ? env : { ...env, SKYLIGHT_INSTANCE: instance };
  const windowShow = shellMode === 'auto' && env.IO_WORKBENCH_SHELL_SPAWN !== 'never'
    ? createWindowShow({
      now,
      warn,
      shellState: readHostShellStatus,
      attached: () => {
        const state = readHostShellStatus();
        return state.attached === true || state.windowOpen === true;
      },
      spawnShell: (options) => spawnShell({
        ...(spawnShell === spawnShellProcess && host.services?.uiSession ? {
          bootstrap: child => ({ token: host.services.uiSession.attach(child), port: host.httpPort }),
        } : {}),
        reason: options?.reason ?? 'host-ready',
        env: shellSpawnEnv,
      }),
    })
    : null;

  // P5 切换/回滚与 Host 启动共用同一把跨进程维护锁：先实际取得锁，再检查状态并启动服务，
  // 持锁直到启动完成/失败返回；避免“只查标志后迁移在服务起来前插入”的竞争窗口。
  // 目标根已有数据时在存储根迁移之前就持锁（迁移/回滚/启动真正排他）；目标根不存在或为空时
  // 先让 storageMigration 搬入旧数据，否则提前创建 migration-p5 会被误判成“新根已有数据”。
  let p5StartupLock = null;
  let p5StartupLockError = null;
  const acquireP5StartupLock = async () => {
    try {
      p5StartupLock = await acquireP5MaintenanceLock({
        sshDir: resolvedDataDir,
        kind: 'host-start',
        waitMs: 10000,
        rejectKinds: ['migration', 'rollback'],
      });
      return true;
    } catch (error) {
      p5StartupLockError = error;
      return false;
    }
  };
  const refuseForP5Lock = () => {
    host.state = 'error';
    host.acquireError = {
      code: 'host/start-failed',
      message: `P5 migration maintenance mode is active (${p5StartupLockError?.reason ?? 'lock-busy'}); finish or roll back migration before starting Host`,
    };
    return host;
  };
  let existingTargetEntries = [];
  try { existingTargetEntries = await readdir(resolvedDataDir); } catch { existingTargetEntries = []; }
  if (existingTargetEntries.length > 0 && !(await acquireP5StartupLock())) {
    return refuseForP5Lock();
  }

  // ① 存储根迁出 .dsh：旧 `~/.dsh/storages/io-workbench/{ssh,logs}` → Skylight 存储根。
  //    必须先于 U6 迁移（后者在 dataDir 里写标记/改写档案）：迁移完旧数据再跑它。
  //    在拿锁与构造存储之前执行一次；只告警，绝不阻断启动。
  //
  //    隔离实例（--instance）跳过：迁移源在用户主目录（隔离存储之外），跑一次就会把
  //    生产旧数据搬进隔离根并从原处删掉。第五批收口，评审问题②。
  if (isolatedInstance && (typeof storageMigration === 'function' || typeof launcherMigration === 'function')) {
    warn('[host] 隔离实例（--instance）：跳过存储根与启动器偏好迁移（迁移源在隔离存储之外）');
  }
  if (!isolatedInstance && (migrateSsh || migrateLogs) && typeof storageMigration === 'function') {
    try {
      await storageMigration({ env, platform, home: resolvedHome, warn, migrateSsh, migrateLogs });
    } catch (error) {
      warn(`[host] 存储根迁移失败（${error?.code ?? error?.message ?? error}），继续启动`);
    }
  }
  if (p5StartupLock === null && !(await acquireP5StartupLock())) {
    return refuseForP5Lock();
  }
  try {
  const p5Status = await p5MaintenanceStatus({
    sshDir: resolvedDataDir,
    ignoreLockToken: p5StartupLock.token,
  });
  if (p5Status.active) {
    host.state = 'error';
    host.acquireError = {
      code: 'host/start-failed',
      message: `P5 migration maintenance mode is active (${p5Status.reason}); finish or roll back migration before starting Host`,
    };
    return host;
  }

  // ①b 迁移钩子（P5 不再做 U6 默认桶搬运；`uncategorized` 归位只由显式 `app/migrate.mjs --phase P5 --commit` 迁移器处理）。
  if (typeof migrate === 'function') {
    const report = await migrate({ dataDir: resolvedDataDir, logsDir: resolvedLogsDir, sshDir: join(resolvedDataDir, 'ssh'), warn });
    for (const message of report?.warnings ?? []) warn(message);
  }

  // ①c 改名 Skylight：旧 CLI 启动器偏好迁到新目录（只告警，绝不阻断启动）。
  //     隔离实例跳过：新旧位置都在 `%LOCALAPPDATA%`/家目录（隔离存储之外），
  //     否则隔离实例启动就会改写生产目录（评审问题②）。
  if (!isolatedInstance && typeof launcherMigration === 'function') {
    try {
      await launcherMigration({ env, warn });
    } catch (error) {
      warn(`[host] launcher 偏好迁移失败（${error?.code ?? error?.message ?? error}），继续启动`);
    }
  }

  // ② 锁：L1–L3。抢不到就什么都不写，把错误原样交回启动器。
  const acquired = typeof acquire === 'function'
    ? await acquire({ ...paths })
    : await acquireInstance({
      ...paths,
      now,
      warn,
      shellMode,
      spawn: spawn ?? buildHostSpawn({ env, instance }),
      ...(probeHealth === undefined ? {} : { probeHealth }),
      ...(readLock === undefined ? {} : { readLock }),
      ...(isProcessAlive === undefined ? {} : { isProcessAlive }),
      ...(hello === undefined ? {} : { hello }),
    });
  if (acquired?.ok === false) {
    host.state = 'error';
    host.acquireError = acquired.error;
    return host;
  }

  const announcement = createAnnouncement({ directory: resolvedDirectory, token, lock: paths.lockFile, now });
  host.announcementFile = announcement.file;

  // ③ 真实服务（§2.1 L5）：缺省装配 `app/services.mjs`（生产就是它），测试可换替身或显式
  //    `services: null`（U5 的启动顺序用例只看迁移/锁与占位）。这里**不造 null 占位**：
  //    `services: null` 是测试明确要的"没有服务"，不是生产的默认。
  // 事件总线先造好再装配服务：状态迁移由服务在自己的迁移点发出（§4.5「事件与动作同源」），
  // 所以它必须比服务先生效，不能等服务建完再补挂。
  const wired = typeof services === 'function'
    ? services({
      ...(debugServiceOptions !== null && typeof debugServiceOptions === 'object' ? debugServiceOptions : {}),
      warn,
      now,
      env,
      platform,
      dataDir: resolvedDataDir,
      logsDir: resolvedLogsDir,
      events: host.events,
      registry: host.registry,
      clientRegistry: clients,
      updateActivity,
    })
    : (services ?? null);
  if (wired !== null) {
    host.services = wired;
    host.serial = wired.sessions ?? null;
    host.logArchive = wired.logs?.archive ?? null;
    host.profiles = wired.profiles ?? null;
    host.commandGuard = wired.guard ?? null;
    host.ssh = wired.ssh ?? null;
    for (const missing of wired.unavailable ?? []) warn(`[host] 服务未装配：${missing}`);
  }
  // ④ 动作面 + HTTP 服务器：先接好服务、再监听，最后才宣告 URL。
  //    `/events` 要读会话投影，`/channel/stream` 要订阅会话，所以 `service` 传同一个会话服务。
  const http = createServer === undefined
    ? createHostServer({
      clientRegistry: clients,
      service: wired?.sessions ?? null,
      events: host.events,
      host: () => ({ state: host.state, pid: process.pid, startedAt: host.startedAt, version: hostVersion() }),
      liveness,
      projects: wired?.projects ?? null,
      uiSession: wired?.uiSession ?? null,
      occupancyContext: () => ({ protectedWork: protectedWork() }),
      logicMcp: wired?.logicMcpEnabled === true,
      powerMcp: wired?.powerMcpEnabled === true,
      env,
      powerProfile: wired?.power?.profile ?? null,
      bench: wired?.bench ?? null,
      audit: wired?.audit ?? null,
      log: warn,
    })
    : createServer({ clientRegistry: clients, events: host.events, now });
  host.dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: wired ?? {},
    bindings: {
      // 动作自己没有服务可挂的那几条事件（`session.closing` / `session.active`）走这条总线。
      events: host.events,
      hostStatus: () => ({ ...http.bindings.hostStatus(), version: hostVersion() }),
      // `host.shutdown` 只走 S2 的受理（真正的 S3/S4 由 `runShutdown` 跑）。S2 只认
      // dispatcher 验证后的 identity/capability：非人类能力给 `host/human-only`，关闭中
      // 再来的给 `host/shutting-down`——都由 U5 判；不把 body.client 交给它。
      shutdown: async ({ identity, reason }) => {
        const accepted = await host.requestShutdown(identity, { reason });
        // S2 先回 accepted，S3/S4 在写回响应后跑；失败留在原窗口由显式停止状态机说明。
        if (accepted?.ok === true && accepted.value?.alreadyStopping !== true) {
          setImmediate(() => {
            host.runShutdown(identity, { reason }).then(
              (result) => host.onShutdownDone?.(result),
              (error) => {
                liveness.cancelStop();
                warn(`[host] 关闭流程失败：${error?.code ?? error?.message ?? error}`);
                host.onShutdownFailed?.(error);
              },
            );
          });
        }
        return accepted;
      },
      // §4.4 A：没注入起窗能力（`--shell=never`）时**不加**这个键——动作层如实回 host/internal。
      ...(windowShow === null ? {} : {
        show: async () => {
          const shown = await windowShow.show();
          if (shown.ok === false) return shown;
          const value = shown.value ?? {};
          // §4.4 A 的返回列字面是 `open:true`：attached 与「30s 去抖期内没有 spawn」都算 open，
          // 该情形只由 `spawned:false` 区分（§4.3 只钉 spawned）；open 不表示"此刻一定有壳连着"。
          return {
            open: true,
            spawned: value.spawned === true,
            attached: value.attached === true,
          };
        },
      }),
    },
    now,
    ...(wired?.controlAuthorizer === undefined ? {} : { controlAuthorizer: wired.controlAuthorizer }),
    updateActivity,
  });
  http.attach?.({ dispatcher: host.dispatcher });
  host.http = http;
  // ④ 之后主机状态三字段的真实来源：`/events` 的 `client=shell` 连接 + 壳自报的 pid/window。
  hostShellStatus = () => http.bindings?.hostStatus?.()?.shell ?? NO_SHELL_STATE;

  // 启动的后半段（监听 → 通告 → running）作为一个整体收尾：管道 bind 失败（另一个实例
  // 已经赢了这轮竞争）时，前面已经起来的 HTTP 与服务必须关掉——`startPruneTimer` 这类
  // ref 着的句柄不收，进程会一直不退出，启动器只能等到 60s 超时。
  let lockWritten = false;
  try {
    host.httpPort = await http.listen();

    // 管道监听本身就是锁：先绑上，再写"尸检线索"与发现文件。
    host.lock = { state: 'bound', mode: acquired?.mode ?? 'spawn', pid: acquired?.pid ?? process.pid };
    host.server = await listen({
      pipe: paths.pipe,
      token,
      // 发现文件的 url 是 HTTP 终点：只走管道的话它是 null，/health 三证永远过不了。
      url: http.url ?? null,
      hello: () => helloPayload({ pid: process.pid, discoveryFile: announcement.file, state: host.state, startedAt: host.startedAt }),
    });
    host.url = host.server?.url ?? http.url ?? null;
    await announcement.publish({ url: host.url });
    await writeLockFile(paths.lockFile, {
      pid: process.pid,
      pipe: paths.pipe,
      discoveryFile: announcement.file,
      startedAt: host.startedAt,
    });
    lockWritten = true;
    host.state = 'running';
    // 慢启动超过保活时长时也保证从可服务起至少保活一个完整窗口。
    liveness.markRunning();
    host.events.publish('host.state', { host: { state: 'running', pid: process.pid, startedAt: host.startedAt } });
    // §4.3 M7：`--shell=auto`（代理/CLI 拉起的主机）ready 之后 **spawn 壳一次**；壳已 attached
    // 或窗口已开时跳过。异步起，不挡主机对外的可用性；结果留在 `shellLaunch` 供测试等待。
    if (windowShow !== null) {
      host.shellLaunch = windowShow.show().then(
        (shown) => {
          if (shown?.ok === false) warn(`[host] 自动拉起壳失败：${shown.error?.message ?? ''}`);
          return shown;
        },
        (error) => {
          warn(`[host] 自动拉起壳失败：${error?.message ?? error}`);
          return null;
        },
      );
    }
  } catch (error) {
    // bind 就输了的时候 `host.lock.json` 还是别人的线索：只删自己写过的（`removeLock`）。
    await closeShared(host, announcement, resolvedLogsDir, paths.lockFile, warn, { removeLock: lockWritten });
    throw error;
  }

  /** 本进程的 hello 回应（§4.1）：没有 token。 */
  host.hello = () => helloPayload({
    pid: process.pid,
    discoveryFile: announcement.file,
    state: host.state,
    startedAt: host.startedAt,
  });

  /** S1 的门：人类能力 + 原子占用复核 + 新连接闸门。 */
  host.requestShutdown = async (caller, options) => {
    if (caller?.capabilities?.shutdownHost !== true) return host.shutdown.request(caller, options);
    if (host.shutdown.stopping) return host.shutdown.request(caller, options);
    const gate = liveness.beginStop({ shellAttached: hostShellStatus().attached === true, protectedWork: protectedWork() });
    if (gate.ok !== true) return { ok: false, error: { code: gate.code, message: gate.message } };
    const accepted = await host.shutdown.request(caller, options);
    if (accepted.ok !== true) liveness.cancelStop();
    return accepted;
  };

  /** S2–S4 → 清发现文件与租约 → 关管道；返回 `{exitCode}`（超时也是 0）。 */
  host.runShutdown = async (caller, options = {}) => {
    // 内部/自然空闲退出：跳过占用闸门（此时本来就没有占用者）。
    const accepted = options?.internal === true
      ? await host.shutdown.request(caller, options)
      : await host.requestShutdown(caller, options);
    if (accepted.ok === false) return accepted;
    const result = await host.shutdown.run(options);
    // S4：host.stopped 已经在 run() 里发过，这里才关 socket。
    await closeShared(host, announcement, resolvedLogsDir, paths.lockFile, warn);
    return result;
  };

  host.dispose = () => closeShared(host, announcement, resolvedLogsDir, paths.lockFile, warn);

  /**
   * 自带 Host 空闲保活退出：无客户端（shell /events 或存活 MCP/CLI）且无受保护任务
   * （烧录/调试/在飞操作）时，由 liveness 按 `idleKeepAliveMs` 计时（默认 45s，30–60s 区间）；
   * 到期后走原子复核 + 关闸门（`requestShutdown` → `beginStop`），受理后新连接按既有
   * 409 host/shutting-down 语义。保活期间窗口重开/新客户端连接只会清零计时并复用原 Host，
   * 不会收到 shutting-down。关窗本身不发任何停机。
   *
   * 定时器只保留 `idlePoll`（500ms：刷新占用签名 + 判定空闲），旧的 `idleExitDelayMs`
   * 二段延时定时器已删除，不留双轨。
   */
  let idleExitHook = null;
  let idleShutdownInFlight = false;
  const evaluateIdle = () => {
    if (host.state !== 'running' || host.shutdown.stopping || idleShutdownInFlight) return;
    const current = liveness.snapshot({
      shellAttached: hostShellStatus().attached === true,
      protectedWork: protectedWork(),
    });
    if (!current.canIdleExit) return;
    idleShutdownInFlight = true;
    const release = () => { idleShutdownInFlight = false; };
    let accepted;
    try {
      // requestShutdown 在第一个 await 之前同步调用 liveness.beginStop：复核与关闸门同一拍。
      accepted = host.requestShutdown(ROOT_SHELL_IDENTITY, { reason: 'idle' });
    } catch (error) {
      liveness.cancelStop();
      release();
      warn(`[host] 空闲退出失败：${error?.code ?? error?.message ?? error}`);
      return;
    }
    Promise.resolve(accepted).then((result) => {
      if (result?.ok !== true) {
        liveness.cancelStop();
        release();
        return;
      }
      if (result.value?.alreadyStopping === true) {
        release();
        return;
      }
      host.shutdown.run({ reason: 'idle' }).then(
        async (outcome) => {
          clearInterval(idlePoll);
          await closeShared(host, announcement, resolvedLogsDir, paths.lockFile, warn);
          if (idleExitHook !== null) idleExitHook(outcome);
          host.onShutdownDone?.(outcome);
        },
        (error) => {
          liveness.cancelStop();
          release();
          warn(`[host] 空闲退出失败：${error?.code ?? error?.message ?? error}`);
        },
      );
    }, (error) => {
      liveness.cancelStop();
      release();
      warn(`[host] 空闲退出失败：${error?.code ?? error?.message ?? error}`);
    });
  };
  /** 进程入口注入的退出调度（测试可传 stub，默认 process.exitCode）。 */
  host.onIdleExit = (callback) => { idleExitHook = callback; };
  liveness.onOccupancyChange?.(() => {
    if (host.state !== 'running') return;
    host.events.publish('host.state', { host: { state: host.state, pid: process.pid, startedAt: host.startedAt } });
    evaluateIdle();
  });
  const originalEventsPublish = host.events.publish?.bind(host.events);
  if (originalEventsPublish) {
    host.events.publish = (type, data) => {
      const result = originalEventsPublish(type, data);
      evaluateIdle();
      return result;
    };
  }
  // /events 连接断开不经过事件总线：用短周期巡检兜住最后一条连接的离开；
  // 同一拍也 refresh 占用签名，让已退出客户端进程的变化及时发布 host.state。
  const idlePoll = setInterval(() => {
    if (host.state === 'running' && !host.shutdown.stopping) liveness.refresh();
    evaluateIdle();
  }, 500);
  idlePoll.unref?.();
  const disposeOriginal = host.dispose;
  host.dispose = () => {
    clearInterval(idlePoll);
    return disposeOriginal();
  };
  const runShutdownOriginal = host.runShutdown;
  host.runShutdown = async (...args) => {
    clearInterval(idlePoll);
    return runShutdownOriginal(...args);
  };
  return host;
  } finally {
    await p5StartupLock.release();
  }
}

async function closeShared(host, announcement, logsDir, lockFile, warn, { removeLock = true } = {}) {
  if (host.state === 'stopped') return;
  // 先关对外入口（HTTP + WS），再关管道：客户端先看到"连不上"，而不是半开的连接。
  try {
    await host.http?.close?.();
  } catch (error) {
    warn(`[host] HTTP 关闭失败：${error?.code ?? error?.message ?? error}`);
  }
  try {
    await host.server?.close?.();
  } catch (error) {
    warn(`[host] 管道关闭失败：${error?.code ?? error?.message ?? error}`);
  }
  // 服务最后收尾：会话先关完（S3 已经做过），这里放掉归档定时器与订阅。
  try {
    await host.services?.dispose?.();
  } catch (error) {
    warn(`[host] 服务收尾失败：${error?.code ?? error?.message ?? error}`);
  }
  await announcement.clear();
  await clearOwnLeases(logsDir);
  if (removeLock) await rm(lockFile, { force: true });
  host.state = 'stopped';
}

/** 同步清理本进程持有的锁与发现文件（进程退出兜底；只删 pid 属于自己的锁）。 */
export function cleanupOwnHostFilesSync({ lockFile, announcementFile, pid = process.pid } = {}) {
  let removedLock = false;
  let removedAnnouncement = false;
  if (typeof lockFile === 'string' && lockFile !== '') {
    try {
      const parsed = JSON.parse(readFileSync(lockFile, 'utf8'));
      if (parsed?.pid === pid) {
        rmSync(lockFile, { force: true });
        removedLock = true;
      }
    } catch {
      // 锁不存在/损坏/不是自己的：不动别人的线索。
    }
  }
  if (typeof announcementFile === 'string' && announcementFile !== '' && isOwnDiscoveryFile(announcementFile, pid)) {
    try {
      rmSync(announcementFile, { force: true });
      removedAnnouncement = true;
    } catch {
      // 发现文件已被清理：忽略。
    }
  }
  return { removedLock, removedAnnouncement };
}

/** 发现文件归属校验：只看本进程的 `host-<pid>-<token8>.json`（不删其它进程的文件）。 */
function isOwnDiscoveryFile(file, pid) {
  const base = String(file).split(/[\\/]/).pop() ?? '';
  return base.startsWith(`host-${pid}-`) && base.endsWith('.json');
}

/**
 * 进程退出/系统关机信号兜底：收到信号先走正常 dispose（关 HTTP/管道、清发现文件与锁、
 * 收尾服务），再退出。Windows 关机通常直接终止进程（不保证投递 JS 信号），此时由入口注册的
 * `process.once('exit')` 同步兜底删本进程的锁与发现文件。
 */
export function installProcessSignalCleanup(host, { proc = process, exit = (code) => proc.exit?.(code) } = {}) {
  let handling = false;
  const handler = () => {
    if (handling) return;
    handling = true;
    Promise.resolve()
      .then(() => host?.dispose?.())
      .catch(() => {})
      .finally(() => {
        cleanupOwnHostFilesSync({
          lockFile: host?.paths?.lockFile,
          announcementFile: host?.announcementFile,
          pid: process.pid,
        });
        try { exit(0); } catch { /* 测试桩 */ }
      });
  };
  const signals = process.platform === 'win32'
    ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']
    : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) {
    try { proc.on?.(signal, handler); } catch { /* 平台不支持该信号 */ }
  }
  return () => {
    for (const signal of signals) {
      try { proc.off?.(signal, handler); } catch { /* 忽略 */ }
    }
  };
}

/* ───────────────────────────── 进程入口（U39） ───────────────────────────── */

/**
 * 本文件是不是被**直接执行**的入口。被测试/其它模块 import 时必须零副作用。
 *
 * Windows 大小写不敏感，且 argv[1] 可能是相对路径或符号链接：两边都 realpath 成真实
 * 路径，Windows 再按大小写不敏感比较。只比字符串的话，`node app\MAIN.MJS` 会静默不启动。
 */
function invokedDirectly() {
  const invoked = process.argv[1];
  if (typeof invoked !== 'string' || invoked === '') return false;
  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    const entry = realpathSync(resolve(invoked));
    return process.platform === 'win32'
      ? self.toLowerCase() === entry.toLowerCase()
      : self === entry;
  } catch {
    // argv[1] 不存在（`node -e` / REPL）或 realpath 失败：不是本文件被直接执行。
    return false;
  }
}

const SHELL_SWITCH = '--shell=';
const INSTANCE_FLAG = '--instance';
const INSTANCE_SWITCH = '--instance=';

/**
 * 可选的实例标识：`--instance=NAME`（也接受空格分隔的完整参数 `--instance NAME`）。
 * 只认这两种写法：`--instancefoo`/`--instancex=1` 这类近似前缀一律报错，不把后面的参数
 * 猜成实例名（第五批收紧；此前 `--instancefoo bar` 会把 `bar` 当实例名）。
 * 空 = 契约默认管道名。NAME 只加在管道后缀 `skylight.<homedir哈希>.<NAME>` 上，
 * **不**改变锁/发现目录；所以 `instanceIsolationRefusal` 会拒绝「存储根仍是平台默认」的组合。
 * 名字限制在 1..64 的 `[A-Za-z0-9._-]`，且拒绝单独的 `.`/`..`（避免看起来像路径分量）。
 *
 * @param {string[]} argv
 * @returns {string}
 */
export function instanceFrom(argv = []) {
  let instance = '';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (typeof arg !== 'string' || !arg.startsWith(INSTANCE_FLAG)) continue;
    let value;
    if (arg === INSTANCE_FLAG) {
      const next = argv[index + 1];
      // 下一个 token 是开关就不猜：`--instance --shell=never` 是缺值，不是实例名。
      if (typeof next !== 'string' || next.startsWith('-')) {
        throw new TypeError(
          `app/main.mjs ${INSTANCE_FLAG} needs a value (got ${JSON.stringify(typeof next === 'string' ? next : '')})`,
        );
      }
      value = next;
      index += 1;
    } else if (arg.startsWith(INSTANCE_SWITCH)) {
      value = arg.slice(INSTANCE_SWITCH.length);
    } else {
      throw new TypeError(
        `app/main.mjs only knows ${INSTANCE_FLAG}=NAME or ${INSTANCE_FLAG} NAME (got ${arg})`,
      );
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(value) || value === '.' || value === '..') {
      throw new TypeError(`app/main.mjs --instance needs 1..64 of [A-Za-z0-9._-] (got ${JSON.stringify(value)})`);
    }
    instance = value;
  }
  return instance;
}

/** 路径比较口径：win32 用 win32 规则（分隔符归一 + 大小写不敏感）；其它平台用本机规则。 */
function normalizeFsPath(value, platform) {
  const absolute = platform === 'win32' ? win32Path.resolve(value) : resolve(value);
  return platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/**
 * `--instance` 的隔离护栏（第五批收口，评审问题①）。
 *
 * 实例后缀只改管道名；`host.lock.json` 与发现文件仍在存储根里。只带 `--instance` 而
 * 存储根还是平台默认（`%LOCALAPPDATA%\skylight` / `~/.local/state/skylight`）时：
 * 同目录并行会互相覆盖锁，任一实例退出还会无条件删掉共享锁（生产 Host 的锁也在这里）。
 * 因此这种组合直接拒绝启动；要并行/隔离必须把存储根指到别处（`SKYLIGHT_HOME` 或显式
 * `directory`），并且每个实例各用一个根。
 *
 * @returns {string|null} 拒绝原因；null = 允许启动。
 */
export function instanceIsolationRefusal({
  instance = '',
  directory,
  env = process.env,
  platform = process.platform,
  home = homedir(),
} = {}) {
  if (instance === '') return null;
  const actual = directory ?? resolveHostDirectory({ env, platform, home });
  // 平台默认根 = 忽略显式覆盖（SKYLIGHT_HOME / 旧名）后再算一遍；SKYLIGHT_HOME 指回
  // 默认根时同样算「没有隔离」。
  const bare = { ...env };
  delete bare.SKYLIGHT_HOME;
  delete bare.IO_WORKBENCH_HOME;
  const defaultRoot = resolveHostDirectory({ env: bare, platform, home });
  if (normalizeFsPath(actual, platform) !== normalizeFsPath(defaultRoot, platform)) return null;
  return `app/main.mjs --instance only namespaces the pipe; the lock/discovery directory is still the shared default ${defaultRoot}. Set SKYLIGHT_HOME to a dedicated directory (one per instance) before using --instance.`;
}

/**
 * 只认 `--shell=never|auto`（缺省 `auto`，§4.3 末句）。别的 `--shell...` 一律报错：猜一个值
 * 等于让 `buildHostSpawn` 的冻结开关（§4.3 L3）在主机侧被悄悄改写。无关参数不看。
 *
 * @param {string[]} argv
 * @returns {'never'|'auto'}
 */
function shellModeFrom(argv = []) {
  let mode = 'auto';
  for (const arg of argv) {
    if (typeof arg !== 'string' || !arg.startsWith('--shell')) continue;
    const value = arg.startsWith(SHELL_SWITCH) ? arg.slice(SHELL_SWITCH.length) : null;
    if (value !== 'never' && value !== 'auto') {
      throw new TypeError(`app/main.mjs only knows --shell=never|auto (got ${arg})`);
    }
    mode = value;
  }
  return mode;
}

/**
 * `host.shutdown` 的受理（S2）只回 `accepted`；真正的 S3/S4 由本进程的 `runShutdown` 跑
 * ——壳在另一个进程里，不可能跨进程调用它。`/rpc` 的 accepted 要先回给调用方，所以把
 * 关闭放到 `setImmediate`（同一轮里响应已写回 socket）。
 */
function installShutdownRunner(host) {
  // 关闭流程本身由 createMainHost 的显式停止/空闲退出路径排程；这里只接退出码。
  host.onShutdownDone = (result) => {
    process.exitCode = Number.isInteger(result?.exitCode) ? result.exitCode : 0;
  };
  host.onShutdownFailed = (error) => {
    process.stderr.write(`[host] 关闭流程失败：${error?.code ?? error?.message ?? error}\n`);
    process.exitCode = 1;
  };
  // createMainHost 返回到这里之间有一个极小的窗口：受理若已经发生（stopping 已置位），
  // 补跑一次，关闭不会因为安装晚了一步而永远不开始。这是主机自己的已知人类身份。
  if (host.shutdown.stopping) {
    setImmediate(() => {
      host.runShutdown(ROOT_SHELL_IDENTITY, {}).then(
        (result) => host.onShutdownDone?.(result),
        (error) => host.onShutdownFailed?.(error),
      );
    });
  }
}

/**
 * 生产入口：`buildHostSpawn` 把本文件当 `node app/main.mjs --shell=never|auto` 拉起。
 *
 * 本进程就是启动器 L1–L4 选出来的那台主机，所以不再走 `acquireInstance`——那会再 spawn
 * 一个 main.mjs，形成进程链。互斥由下面管道 bind 本身决出（§4.3「管道就是锁」）；bind
 * 拿到 EADDRINUSE 说明另一个实例先到了，按 L4 以退出码 2 收场，启动器据此回 L1 附着。
 */
async function main() {
  let shellMode;
  let instance;
  try {
    shellMode = shellModeFrom(process.argv.slice(2));
    instance = instanceFrom(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[host] ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  let host;
  try {
    host = await createMainHost({
      shellMode,
      instance,
      // 入口进程自己就是"抢到锁"的那一个：只把结果告诉组合根，不再重复 L3 的 spawn。
      acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
    });
  } catch (error) {
    // 管道已被另一个实例绑住 = 输掉锁竞争（L4 exit 2）；其它启动失败是 exit 1。
    const code = typeof error?.code === 'string' ? error.code : null;
    const reason = typeof error?.details?.reason === 'string' ? error.details.reason : null;
    const suffix = code === null ? '' : ` [${code}${reason === null ? '' : `:${reason}`}]`;
    process.stderr.write(`[host] 启动失败：${error?.message ?? error}${suffix}\n`);
    process.exitCode = error?.code === 'EADDRINUSE' ? 2 : 1;
    return;
  }

  installShutdownRunner(host);
  installProcessSignalCleanup(host);
  process.once('exit', () => {
    cleanupOwnHostFilesSync({
      lockFile: host.paths?.lockFile,
      announcementFile: host.announcementFile,
      pid: process.pid,
    });
  });
}

if (invokedDirectly()) {
  await main();
}
