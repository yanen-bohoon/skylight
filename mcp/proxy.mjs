#!/usr/bin/env node
/**
 * stdio 薄代理（U20）：把 v0 的 MCP stdio 协议原样接回来，一次 tools/call 落到主机 `POST /rpc`。
 *
 * 工具面只有一份，在 `host/mcp-face.js`：工具名、参数校验、`工具名 → 动作名`、结果与错误
 * 形状都从那里取，本文件不写第二份表（G2 / §4.7）。本文件只多两件代理专属的事：
 *   1. stdio 分帧与三条 JSON-RPC 方法（`createStdioServer` / `createMcpServer` 搬自 v0）；
 *   2. “第一次连不上主机时拉一次”的连接管理（§4.7“代理能拉主机”）。
 *
 * 拉主机一行都不重写：L1–L5 在 `app/lock.mjs`（管道 hello / 接管 / spawn / 等就绪）与
 * `app/launch.mjs`（就绪三证 / 发现文件）里（§5 写明这是壳与代理共用的唯一实现）。代理只把
 * 壳开关写成 `--shell=auto`：主机 ready 后由主机自己 spawn 壳，代理**不调** `host.window.show`
 * （N5：避免“壳还没 attach 又 spawn 一个”的双壳竞态）。
 *
 * U22（§4.1 K3 / §6）：代理**不**拿发现文件里的 root token 直连 `/rpc`。每次工具调用都从
 * 参数里取显式 `project`（§5.4.2；旧 `--project` 只告警忽略，env/cwd 不再兜底），用 root token
 * 调 `POST /client/register {kind:'mcp', project, agent, pid}` 换出该项目的**项目级令牌**并按
 * `url + project` 缓存（同一项目只注册一次，并发共享在飞 Promise，LRU 上限 32）。`/rpc` 只带
 * 项目级令牌；`agent` 只从 `--agent-name` > `DSH_AGENT_NAME` > MCP `clientInfo.name` 解析。
 * 可选白名单 `--allow-project`（可重复）或 `SKYLIGHT_ALLOWED_PROJECTS`（逗号分隔；旧名
 * `DSH_IO_WORKBENCH_ALLOWED_PROJECTS` 仅在新名未设置时兼容回退）。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { cancelledResult, deadlineExceededResult, errorMessage, failure } from '../host/operation-result.js';
import { DEV_SESSION_MODEL_VERSION, ENDPOINTS, PROTOCOL_VERSION, operationDeadlineMs } from '../host/protocol.js';
import { createHostClient } from './host-client.mjs';
import {
  TOOLS,
  initializeResult,
  mcpError,
  mcpProjectKeyProblem,
  mcpResult,
  rpcRequest,
  toolArgumentFailure,
} from '../host/mcp-face.js';
import {
  EXTENSION_UNSUPPORTED_CODE,
  INVALID_TOOL_NAME_MESSAGE,
  JSONRPC_INVALID_PARAMS,
  createCatalogCursorStore,
  extensionToolEntry,
  normalizeDeploymentPolicy,
  deploymentPolicyFromEnv,
  toolNameOf,
  toolsListPage,
} from '../host/mcp-catalog.js';
import { probeHostHealth, resolveHostDirectory, resolveLockPaths, resolveUserHome } from '../app/announce.mjs';
import { findDiscoveryForPid, readDiscovery, waitForHost } from '../app/launch.mjs';
import { acquireInstance, buildHostSpawn, helloOnPipe, probeInstance } from '../app/lock.mjs';

/** `/health` 的等待上限：与 `app/announce.mjs` 的探活同一个口径（1.5s）。 */
const HEALTH_TIMEOUT_MS = 1500;

/** `host-not-running` 的对外文案（§4.7：保留“先问 owner”，并说明代理已经尝试过一次）。 */
const NOT_RUNNING_MESSAGE = '主机没有在运行（代理最多只尝试启动一次）；请把这件事告诉 owner，并等他决定。';

/** 拉过一次但没成功时的文案：与“没开”区分开（§4.7：文案改为“已尝试启动但失败”）。 */
const LAUNCH_ATTEMPTED_MESSAGE = '已尝试启动主机但没有成功；请把这件事告诉 owner，并等他决定。';

/** 启动失败的对外文案（v4-H：MCP 面说“已尝试启动但失败”，不是“没开”）。 */
const LAUNCH_FAILED_PREFIX = '已尝试启动主机但失败：';

/**
 * 自报身份字段（§5.4.2）：`projectKey`/`agent`/`scope` 一律不从工具参数透传；显式 `project`
 * 由 `rpcRequest` 映射成 `params.projectKey` 提示（与项目级令牌绑定值一致）。
 */
const IDENTITY_ARGUMENTS = Object.freeze(['projectKey', 'agent', 'scope']);

/** 项目级令牌缓存上限（§5.4.2：LRU 32，防随机项目键耗尽内存）。 */
const TOKEN_CACHE_LIMIT = 32;

/**
 * 注销收尾统一上限：每条注册累计最多尝试 3 次（普通退役首试一次，关闭阶段在剩余预算内补试），
 * 同时在飞最多 4 笔；待处理上限 64 只约束“已尝试且失败、尚未释放”的积压记录，不淘汰尚未
 * 首次尝试的注册（健康 Host 下排队首试必须全部发出）。关闭阶段总预算 3s，在在途调用全部
 * 收尾之后才开始计时。单次尝试另受 1.5s 期限约束（host-client 的 /client/revoke 默认期限同口径）。
 */
const REVOKE_MAX_ATTEMPTS = 3;
const REVOKE_MAX_CONCURRENT = 4;
const REVOKE_MAX_FAILED_PENDING = 64;
const REVOKE_ATTEMPT_TIMEOUT_MS = 1500;
const CLOSE_REVOKE_BUDGET_MS = 3000;

/** 一个旗标的值：`--name value` 与 `--name=value` 两种写法都认，取第一个。 */
function flagValue(argv, name) {
  const list = Array.isArray(argv) ? argv : [];
  const assigned = `${name}=`;
  for (let index = 0; index < list.length; index += 1) {
    const token = list[index];
    if (typeof token !== 'string') continue;
    if (token === name) return typeof list[index + 1] === 'string' ? list[index + 1] : null;
    if (token.startsWith(assigned)) return token.slice(assigned.length);
  }
  return null;
}

/** 一个可重复旗标的全部值（`--name value` 与 `--name=value` 两种写法都认）。 */
function flagValues(argv, name) {
  const list = Array.isArray(argv) ? argv : [];
  const assigned = `${name}=`;
  const values = [];
  for (let index = 0; index < list.length; index += 1) {
    const token = list[index];
    if (typeof token !== 'string') continue;
    if (token === name) {
      if (typeof list[index + 1] === 'string') {
        values.push(list[index + 1]);
        index += 1;
      }
    } else if (token.startsWith(assigned)) {
      values.push(token.slice(assigned.length));
    }
  }
  return values;
}

/** 旗标是否出现（哪怕后面没有值）；只用于旧 `--project` 的告警忽略。 */
function hasFlag(argv, name) {
  const list = Array.isArray(argv) ? argv : [];
  const assigned = `${name}=`;
  return list.some((token) => typeof token === 'string' && (token === name || token.startsWith(assigned)));
}

/** 非空字符串（trim 后）才算"给了"；空白等于没给——空白项目键会把所有会话推进同一个桶。 */
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/**
 * 显式 `project`（§5.4.2）：只读工具参数 `args.project`，trim 后用唯一判据 `mcpProjectKeyProblem`
 * 校验；缺失/空白/非法返回 null。旧 `--project`/env/cwd 不参与解析。
 *
 * 只 trim、不做路径规范化：主机按**逐字**比较项目键（K3 第 2 条），把 `C:/work/a` 改写成
 * `C:\work\a` 就等于换了一个项目。
 *
 * @param {unknown} args
 * @returns {string | null}
 */
export function projectOf(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const value = args.project;
  return mcpProjectKeyProblem(value) === null ? value.trim() : null;
}

/**
 * 可选项目白名单（§5.4.2）：`--allow-project`（可重复）与
 * `SKYLIGHT_ALLOWED_PROJECTS`（逗号分隔；旧名 `DSH_IO_WORKBENCH_ALLOWED_PROJECTS`
 * 在主名未设置时兼容回退）合并；逐字 trim 后匹配。
 */
function allowProjectsOf({ argv, env, allowProjects }) {
  const allowed = new Set();
  const add = (value) => {
    const text = textOf(value);
    if (text !== null) allowed.add(text);
  };
  for (const value of flagValues(argv, '--allow-project')) add(value);
  const primary = textOf(env?.SKYLIGHT_ALLOWED_PROJECTS);
  const legacy = primary === null ? textOf(env?.DSH_IO_WORKBENCH_ALLOWED_PROJECTS) : null;
  if (primary !== null) {
    for (const part of primary.split(',')) add(part);
  } else if (legacy !== null) {
    for (const part of legacy.split(',')) add(part);
  }
  if (Array.isArray(allowProjects)) {
    for (const value of allowProjects) add(value);
  } else if (typeof allowProjects === 'string') {
    for (const part of allowProjects.split(',')) add(part);
  }
  return allowed;
}

/**
 * `agent` 的解析顺序（§4.7 写死）：`--agent-name` > `DSH_AGENT_NAME` > MCP `clientInfo.name`。
 *
 * 三档都没有就返回 null：注册记录里的 agent 留在空（"不知道"不等于编一个名字）。
 *
 * @param {{ flag?: string | null, env?: object, clientInfoName?: unknown }} [options]
 * @returns {string | null}
 */
export function resolveAgent({ flag, env = {}, clientInfoName } = {}) {
  return textOf(flag) ?? textOf(env.DSH_AGENT_NAME) ?? textOf(clientInfoName);
}

/**
 * `/health` 的探活：pid 说明“是谁在服务”，protocol 说明“是不是这一代主机”。
 *
 * 两个都拿全才允许 `serial_status` 报 `running`——进程在、端口通都不算（§4.7 第四条）。
 * 与 `app/announce.mjs` 的 `probeHostHealth` 不同处只有“把 protocol 也交出来”：这里判的
 * 正是这一条，不能只看 pid。探测失败一律按“没证明活着”处理。
 *
 * @param {string} url
 * @param {{ fetchImpl?: Function, timeoutMs?: number }} [options]
 */
export async function probeLiveHost(url, { fetchImpl = fetch, timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetchImpl(`${url}${ENDPOINTS.HEALTH}`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { alive: false };
  }
  if (!response.ok) return { alive: false };
  let body;
  try {
    body = await response.json();
  } catch {
    return { alive: false };
  }
  if (body?.ok !== true || !Number.isInteger(body.pid)) return { alive: false };
  // B3：/health 必须同时证明 protocol 与 devSessionModelVersion 都与本代理一致。
  if (body.protocol !== PROTOCOL_VERSION || body.devSessionModelVersion !== DEV_SESSION_MODEL_VERSION) {
    return { alive: false };
  }
  return {
    alive: true,
    pid: body.pid,
    protocol: body.protocol,
    devSessionModelVersion: body.devSessionModelVersion,
    state: body.state,
  };
}

/**
 * 一次工具调用要用的连接信息：两个版本必须同时匹配（与 app/launch.mjs 的 hello 校验同口径），
 * 任一不匹配返回 null，调用方按“连不上/协议不匹配”处理。
 */
const linkOf = ({ url, token, pid, protocol, devSessionModelVersion }) => (
  protocol === PROTOCOL_VERSION && devSessionModelVersion === DEV_SESSION_MODEL_VERSION
    ? { url, token, pid, protocol, devSessionModelVersion }
    : null
);

/**
 * 主机连接（代理专属的“连不上就拉一次”）。
 *
 * 状态机只有三格：没有连接 → 发现（管道 hello + 发现文件 + 就绪三证）→ 失败时**最多**拉起
 * 一次。拉起之后无论成败都不再拉：R9 明令只拉一次，避免 agent 把桌面端变成循环拉起的开关。
 *
 * 并发调用共享同一个 `launch` Promise：两个 tools/call 同时发现主机没开，也只会 spawn 一个。
 *
 * @param {{
 *   directory?: string,
 *   pipe?: string,
 *   lockFile?: string,
 *   hello?: Function,         管道 hello（注入给测试；生产是 app/lock.mjs 的 helloOnPipe）
 *   readLock?: Function,
 *   probeHealth?: Function,   app/announce.mjs 形状的 /health 探针（等就绪用）
 *   probeLive?: Function,     pid + protocol 探针（serial_status 用）
 *   spawn?: Function,         acquireInstance 的 spawn（默认 buildHostSpawn()）
 *   settle?: Function,        等子进程/就绪的注入点（默认 app/lock.mjs 的 settleProcess）
 *   now?: () => number,
 *   sleep?: Function,
 *   warn?: (message: string) => void,
 *   fetchImpl?: Function,
 *   client?: object,          主机 HTTP 客户端（默认 createHostClient；测试注入用）
 *   agent?: string,           `--agent-name` 的显式值（缺省从 argv 取）
 *   allowProjects?: string[] | string,  显式白名单（与 --allow-project/env 合并；测试注入用）
 *   project?: unknown,        已废弃：仅为兼容旧调用接受并告警忽略
 *   argv?: string[],          旗标来源（默认 process.argv.slice(2)）
 *   env?: object,             环境变量来源（默认 process.env）
 *   pid?: number,             注册记录里的 pid（默认 process.pid）
 * }} [options]
 */
/**
 * 测试并行隔离：`SKYLIGHT_INSTANCE`（与 Host `--instance` / Rune 同口径）；生产未设置或空白为空串。
 * 显式传入非法实例名（如 `..`、`bad/name`、超长）时返回结构化错误，绝不静默回退默认实例。
 */
function parseInstanceFromEnv(env) {
  const value = env?.SKYLIGHT_INSTANCE;
  if (value === undefined || value === null) return { ok: true, instance: '' };
  if (typeof value !== 'string') {
    return {
      ok: false,
      error: {
        code: 'host/start-failed',
        message: 'SKYLIGHT_INSTANCE 必须是合法实例名字符串（1..64 的 [A-Za-z0-9._-]，且不能是 . / ..）',
        details: { reason: 'invalid-instance', instance: String(value) },
      },
    };
  }
  const raw = value.trim();
  if (raw === '') return { ok: true, instance: '' };
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(raw) || raw === '.' || raw === '..') {
    return {
      ok: false,
      error: {
        code: 'host/start-failed',
        message: `SKYLIGHT_INSTANCE "${raw}" 不是合法实例名（1..64 的 [A-Za-z0-9._-]，且不能是 . / ..）`,
        details: { reason: 'invalid-instance', instance: raw },
      },
    };
  }
  return { ok: true, instance: raw };
}

export function createHostLink({
  directory,
  pipe,
  lockFile,
  hello = helloOnPipe,
  readLock,
  probeHealth = probeHostHealth,
  probeLive = (url) => probeLiveHost(url, { fetchImpl }),
  spawn,
  settle,
  now = Date.now,
  sleep,
  warn = (message) => process.stderr.write(`${message}\n`),
  fetchImpl = fetch,
  client = createHostClient({ fetchImpl, warn }),
  /** 仅独立 stdio 代理进程在退出时关闭全局 undici 连接池；进程内调用方传入的 link 不得破坏其全局 fetch。 */
  closeGlobalDispatcher = false,
  project: legacyProject,
  agent,
  allowProjects,
  argv = process.argv.slice(2),
  env = process.env,
  pid = process.pid,
  initialLink = null,
} = {}) {
  const resolvedHome = resolveUserHome({ env });
  const resolvedDirectory = directory ?? resolveHostDirectory({ env, home: resolvedHome });
  const parsedInstance = parseInstanceFromEnv(env);
  const instanceError = parsedInstance.ok ? null : parsedInstance.error;
  const resolvedInstance = parsedInstance.ok ? parsedInstance.instance : '';
  const paths = instanceError === null
    ? resolveLockPaths({ directory: resolvedDirectory, env, home: resolvedHome, instance: resolvedInstance })
    : { directory: resolvedDirectory, pipe: null, lockFile: null };
  const pipePath = instanceError === null ? (pipe ?? paths.pipe) : null;
  const lockPath = instanceError === null ? (lockFile ?? paths.lockFile) : null;

  /** 旧 `--project`（或旧调用传的 project 选项）只告警忽略：项目只来自工具参数 `project`。 */
  if (hasFlag(argv, '--project') || (legacyProject !== undefined && legacyProject !== null)) {
    warn('[mcp] 忽略旧 --project 配置：MCP 工具调用必须显式传 project 参数');
  }
  const allowSet = allowProjectsOf({ argv, env, allowProjects });
  const agentFlag = agent ?? flagValue(argv, '--agent-name');
  /** MCP `initialize.clientInfo.name`：agent 的最后一档，initialize 到了才知道。 */
  let clientName = null;

  let link = null;
  /**
   * 本进程发出的每一笔注册各自一条记录（按对象入 Set，不按 token 去重覆盖）：
   * `{ token, url, project, uses, attempts, retired, revoked, dropped, queued, rawPending, failedSettled, revokePromise, cancelAttempt }`。
   * 连接失效（forget）/ LRU 淘汰只改变生命周期状态，不丢原 Host URL；确认注销成功后移出。
   */
  const registrations = new Set();
  /** 项目级令牌缓存 `url + '\0' + project → registration`（Map 插入序当 LRU）。 */
  const tokenCache = new Map();
  /** 按项目去重的在飞注册 `key → { promise, waiters, record, result }`。 */
  const tokenInFlight = new Map();
  /** 缓存代数：forget() 递增，旧代在飞注册完成后不得回填新缓存。 */
  let cacheEpoch = 0;
  let closing = false;
  let activeCalls = 0;
  let idleWaiters = [];
  let disposePromise = null;
  /** 注销调度：FIFO + 并发上限，attempts 累计在记录上；关闭阶段共用同一 closeDeadlineAt 预算。 */
  const revokeQueue = [];
  let revokeActive = 0;
  let revokeCloseDeadlineAt = null;
  const revokeChangeWaiters = [];
  let overflowWarned = false;

  /** 注销是否确认释放：必须 ok:true，并显式给出 revoked:true（或 host-client 的 alreadyGone）；裸 ok:true 不算。 */
  const revokeConfirmed = (result) => (
    result !== null && typeof result === 'object'
    && result.ok === true
    && (result.alreadyGone === true || result.revoked === true || result.value?.revoked === true)
  );

  function notifyRevokeChange() {
    for (const resolve of revokeChangeWaiters.splice(0)) resolve();
  }

  function waitForRevokeChange(timeoutMs) {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(done, timeoutMs);
      revokeChangeWaiters.push(done);
    });
  }

  function pumpRevokeQueue() {
    while (revokeActive < REVOKE_MAX_CONCURRENT && revokeQueue.length > 0) {
      const item = revokeQueue.shift();
      const record = item?.record;
      if (record === undefined) continue;
      if (record.revokePromise !== null || record.rawPending > 0 || record.dropped || record.revoked) {
        record.queued = false;
        continue;
      }
      if (record.attempts >= REVOKE_MAX_ATTEMPTS) {
        record.queued = false;
        continue;
      }
      const deadlineAt = item.deadlineAt ?? (closing ? revokeCloseDeadlineAt : null);
      if (deadlineAt !== null && Date.now() >= deadlineAt) {
        record.queued = false;
        continue;
      }
      startRevokeAttempt(record, deadlineAt);
    }
  }

  /** 同步移除队列里已丢弃/已注销记录的引用，避免仍排队的首次请求被悄悄释放。 */
  function removeQueuedRecord(record) {
    if (record === null || record === undefined) return;
    for (let index = revokeQueue.length - 1; index >= 0; index -= 1) {
      if (revokeQueue[index]?.record === record) revokeQueue.splice(index, 1);
    }
    record.queued = false;
  }

  /**
   * 一次有界注销尝试：只有 `revoked:true`（或 host-client 的 `alreadyGone`）才算确认释放；
   * 裸 `{ok:true}`、`value.revoked:false`、异常/超时都保留记录、累计 attempts，不伪装成功。
   * 注入 client 已兑现的 `{ok:false,timedOut:true}` 与普通失败同口径计入已结算失败；只有关闭
   * 截止时 cancelAttempt 产生的本地 `timedOut` 占位不计，待底层请求真正兑现后按实际结果结算。
   *
   * 并发槽位按“底层 client.revoke 真正兑现”计数（rawPending/revokeActive）：即使注入替身
   * 忽略 deadline、不理会取消，也不能在旧请求仍挂起时再放 4 笔导致实际并发翻倍；同一条记录
   * 同样在旧请求收益前不重叠重试。关闭截止时由 cancelAttempt 结束本轮等待并保留未确认状态。
   */
  function startRevokeAttempt(record, deadlineAt) {
    record.queued = false;
    if (record.rawPending > 0) return null;
    record.attempts += 1;
    record.rawPending += 1;
    revokeActive += 1;
    let timeoutMs = REVOKE_ATTEMPT_TIMEOUT_MS;
    if (deadlineAt !== null && deadlineAt !== undefined) {
      timeoutMs = Math.min(timeoutMs, Math.max(1, deadlineAt - Date.now()));
    }
    let settled = false;
    let cancelledByClose = false;
    let resolveAttempt;
    const attempt = new Promise((resolve) => { resolveAttempt = resolve; });
    const cancel = () => {
      if (settled) return;
      settled = true;
      cancelledByClose = true;
      if (record.cancelAttempt === cancel) record.cancelAttempt = null;
      resolveAttempt({ ok: false, timedOut: true });
    };
    record.cancelAttempt = cancel;
    const releaseRaw = (normalized, late) => {
      if (record.rawPending > 0) record.rawPending -= 1;
      if (revokeActive > 0) revokeActive -= 1;
      if (!late) return;
      // 关闭截止后原请求才兑现：成功也要如实回收，失败则重新计入失败积压并唤醒收尾。
      if (revokeConfirmed(normalized) && !record.revoked && !record.dropped) {
        record.revoked = true;
        registrations.delete(record);
        removeQueuedRecord(record);
      } else if (!revokeConfirmed(normalized)) {
        record.failedSettled = true;
        trimFailedPendingRevocations();
      }
      pumpRevokeQueue();
      notifyRevokeChange();
    };
    const finish = (normalized) => {
      if (settled) return false;
      settled = true;
      if (record.cancelAttempt === cancel) record.cancelAttempt = null;
      resolveAttempt(normalized);
      return true;
    };
    const promise = attempt.then((result) => {
      if (record.revokePromise === promise) record.revokePromise = null;
      if (revokeConfirmed(result)) {
        record.revoked = true;
        registrations.delete(record);
        removeQueuedRecord(record);
      } else {
        if (!cancelledByClose) record.failedSettled = true;
        trimFailedPendingRevocations();
      }
      pumpRevokeQueue();
      notifyRevokeChange();
      return result;
    });
    record.revokePromise = promise;
    let raw;
    try {
      raw = client.revoke({ url: record.url, token: record.token, deadlineMs: timeoutMs });
    } catch {
      releaseRaw({ ok: false }, false);
      finish({ ok: false });
      return promise;
    }
    Promise.resolve(raw).then(
      (result) => {
        const normalized = result !== null && typeof result === 'object' ? result : { ok: false };
        const wasPending = finish(normalized);
        releaseRaw(normalized, !wasPending);
      },
      () => {
        const wasPending = finish({ ok: false });
        releaseRaw({ ok: false }, !wasPending);
      },
    );
    return promise;
  }

  function enqueueRevoke(record, deadlineAt = null) {
    if (record === null || record === undefined || record.dropped || record.revoked) return false;
    if (record.queued || record.revokePromise !== null || record.rawPending > 0) return false;
    if (record.attempts >= REVOKE_MAX_ATTEMPTS) return false;
    if (typeof client?.revoke !== 'function') {
      record.dropped = true;
      registrations.delete(record);
      removeQueuedRecord(record);
      return false;
    }
    record.queued = true;
    revokeQueue.push({ record, deadlineAt });
    pumpRevokeQueue();
    return true;
  }

  /**
   * 仅对 failedSettled（至少一次尝试已真正结算为失败）、尚未确认释放的退役记录执行上限 64：
   * 在途首试尚未结算不计入，等它结算为失败时先置 failedSettled 再计入；尚未首次尝试的注册
   * 也不参与。已结算失败记录即便正在补试也计入积压总数，挑选丢弃对象时跳过当前在途条目并
   * 同步清掉其队列引用。
   */
  function trimFailedPendingRevocations() {
    const failed = [...registrations].filter((record) => (
      record.retired && !record.revoked && !record.dropped
      && record.failedSettled === true
      && record.uses === 0
    ));
    let excess = failed.length - REVOKE_MAX_FAILED_PENDING;
    if (excess <= 0) return;
    for (const record of failed) {
      if (excess <= 0) break;
      if (record.revokePromise !== null || record.rawPending > 0) continue;
      record.dropped = true;
      registrations.delete(record);
      removeQueuedRecord(record);
      excess -= 1;
      if (!overflowWarned) {
        overflowWarned = true;
        warn(`[mcp] 失败待注销注册超过 ${REVOKE_MAX_FAILED_PENDING} 条上限，已停止追踪最旧记录`);
      }
    }
  }

  /**
   * 在途结束前不提前注销：`uses` 覆盖「已取得注册但还没发起 RPC」到「RPC/调用收尾」的完整区间。
   * 普通阶段每条记录只在退役且无在途调用时首试一次，后续断流不重扫历史；补试留给关闭预算。
   */
  function maybeRevoke(record) {
    if (closing || record === null || record === undefined) return;
    if (!record.retired || record.uses > 0) return;
    if (record.attempts === 0) enqueueRevoke(record, null);
  }

  function retireRecord(record) {
    if (record === null || record === undefined) return;
    if (record.retired) return;
    record.retired = true;
    trimFailedPendingRevocations();
    maybeRevoke(record);
  }

  /** 每笔调用拿到一次租约；注册尚未返回时也先记等待者，解析时直接转成该记录的 uses。 */
  function leaseOf(record) {
    let released = false;
    return {
      ok: true,
      token: record.token,
      release() {
        if (released) return;
        released = true;
        record.uses -= 1;
        if (record.uses <= 0) {
          record.uses = 0;
          maybeRevoke(record);
        }
      },
    };
  }

  /**
   * 关闭阶段统一收尾：等待在飞注销结果，并在剩余预算内对仍未确认释放的注册补试（受每条累计
   * 尝试上限与并发上限约束）；到预算仍未成功则取消在飞尝试并保留未确认状态，不当作已释放。
   */
  async function drainRevocations() {
    const deadlineAt = revokeCloseDeadlineAt;
    for (const record of [...registrations]) record.retired = true;
    trimFailedPendingRevocations();
    for (;;) {
      if (deadlineAt !== null && Date.now() >= deadlineAt) {
        const cancels = [];
        for (const record of [...registrations]) {
          if (record.revokePromise !== null && typeof record.cancelAttempt === 'function') {
            const pendingAttempt = record.revokePromise;
            record.cancelAttempt();
            cancels.push(pendingAttempt);
          }
        }
        if (cancels.length > 0) await Promise.allSettled(cancels);
        for (const item of revokeQueue.splice(0)) {
          if (item?.record !== undefined) item.record.queued = false;
        }
        break;
      }
      for (const record of [...registrations]) {
        if (record.revoked || record.dropped) continue;
        if (record.revokePromise !== null || record.rawPending > 0 || record.queued) continue;
        if (record.attempts >= REVOKE_MAX_ATTEMPTS) continue;
        if (deadlineAt !== null && Date.now() >= deadlineAt) break;
        enqueueRevoke(record, deadlineAt);
      }
      let active = 0;
      for (const record of [...registrations]) {
        if (record.revokePromise !== null || record.rawPending > 0 || record.queued) active += 1;
      }
      if (active === 0) break;
      const remaining = deadlineAt === null ? REVOKE_ATTEMPT_TIMEOUT_MS : deadlineAt - Date.now();
      if (remaining <= 0) continue;
      await waitForRevokeChange(remaining);
    }
  }
  let launched = false;
  let launchInFlight = null;
  let connectedOnce = false;
  let spawnedChild = null;

  const optionsFor = (extra) => ({ ...extra, ...(sleep === undefined ? {} : { sleep }) });

  const notRunning = () => failure('host-not-running', NOT_RUNNING_MESSAGE);

  /** 从缓存或共享注册拿到项目级令牌租约；失败回 `{ ok:false, error }`。 */
  function acquireProjectToken(target, project) {
    const key = `${target.url}\0${project}`;
    const cached = tokenCache.get(key);
    if (cached !== undefined) {
      tokenCache.delete(key);
      tokenCache.set(key, cached);
      cached.uses += 1;
      return Promise.resolve(leaseOf(cached));
    }
    let entry = tokenInFlight.get(key);
    if (entry === undefined) {
      const epoch = cacheEpoch;
      entry = { waiters: 0, record: null, result: null, promise: null };
      entry.promise = client.register({
        url: target.url,
        rootToken: target.token,
        project,
        agent: resolveAgent({ flag: agentFlag, env, clientInfoName: clientName }),
        pid,
      }).then((registered) => {
        if (registered.ok !== true) {
          warn(`[mcp] /client/register 被拒：${registered.error?.code} ${registered.error?.message ?? ''}`);
          entry.result = registered;
          return registered;
        }
        const token = registered.token;
        if (typeof token !== 'string' || token === '') {
          entry.result = failure('host/internal', '/client/register 的回包里没有令牌');
          return entry.result;
        }
        const record = {
          token,
          url: target.url,
          project,
          // 先记账再入缓存/淘汰：所有已加入的调用在解析瞬间即受保护，不会被立刻注销。
          uses: entry.waiters,
          attempts: 0,
          retired: false,
          revoked: false,
          dropped: false,
          queued: false,
          failedSettled: false,
          rawPending: 0,
          revokePromise: null,
          cancelAttempt: null,
        };
        entry.record = record;
        entry.result = registered;
        registrations.add(record);
        if (epoch === cacheEpoch) {
          tokenCache.set(key, record);
          const evicted = [];
          while (tokenCache.size > TOKEN_CACHE_LIMIT) {
            const oldest = tokenCache.keys().next().value;
            if (oldest === undefined) break;
            const evictedRecord = tokenCache.get(oldest);
            tokenCache.delete(oldest);
            if (evictedRecord !== undefined) evicted.push(evictedRecord);
          }
          for (const evictedRecord of evicted) retireRecord(evictedRecord);
        } else {
          // 注册期间连接已失效：不回到新代缓存，但记录保留原 Host URL，用完即注销。
          retireRecord(record);
        }
        return registered;
      }).finally(() => {
        if (tokenInFlight.get(key) === entry) tokenInFlight.delete(key);
      });
      tokenInFlight.set(key, entry);
    }
    entry.waiters += 1;
    return entry.promise.then((registered) => {
      if (registered.ok !== true) return { ok: false, error: registered.error };
      return leaseOf(entry.record);
    });
  }

  /**
   * 连接失效：只清连接归属与项目缓存（旧代在飞注册不得回填），**不清注册记录**。
   * 已有记录保留原 Host URL 并标记 retired：可访问时按每把令牌的期限有界注销；否则留待 dispose 重试。
   */
  function forget() {
    link = null;
    cacheEpoch += 1;
    tokenCache.clear();
    tokenInFlight.clear();
    for (const record of [...registrations]) retireRecord(record);
  }

  /** 只有 URL、root token、pid、协议代次全部一致，才认为是同一 Host 实例（单令牌过期≠重启）。 */
  function sameHostInstance(left, right) {
    return left !== null && left !== undefined && right !== null && right !== undefined
      && left.url === right.url
      && left.token === right.token
      && left.pid === right.pid
      && left.protocol === right.protocol
      && left.devSessionModelVersion === right.devSessionModelVersion;
  }

  /**
   * 同一 Host 实例内单把项目令牌失效（空闲 TTL 清扫/单令牌撤销）：只剔除失败调用实际使用的
   * 那把令牌及其注册记录，不碰其他项目的缓存、在途注册/调用、注销队列或连接归属。
   * 若并发重注册已把缓存换成新令牌，按 token 匹配避免误删新令牌。
   */
  function invalidateProjectToken(url, project, usedToken) {
    if (typeof url !== 'string' || typeof usedToken !== 'string' || usedToken === '') return;
    const key = `${url}\0${project}`;
    const cached = tokenCache.get(key);
    if (cached !== undefined && cached.token === usedToken) tokenCache.delete(key);
    const matching = [];
    for (const record of registrations) {
      if (record.url === url && record.project === project && record.token === usedToken && !record.retired) {
        matching.push(record);
      }
    }
    for (const record of matching) retireRecord(record);
  }

  /** 主机回的 `host/unauthorized`：信封里的码，或 401 无信封被客户端归一成的同一个码。 */
  const tokenExpired = (outcome) => (outcome.kind === 'refused'
    ? outcome.error?.code === 'host/unauthorized'
    : outcome.result?.ok === false && outcome.result?.error?.code === 'host/unauthorized');

  /**
   * 只读发现：管道 hello（L1，含同锁目录管道附着与协议/权限错配识别）→ 发现文件（L5）→ 就绪三证（L4）。
   * 返回结构化结果：`{ kind: 'found', link }` / `{ kind: 'none' }` / `{ kind: 'rejected', error }`，
   * 避免把协议不符或权限拒绝静默吞成"没找到"进而触发重复拉起或误报缺发现文件。
   */
  async function discoverDetailed() {
    if (instanceError !== null) {
      warn(`[mcp] 拒绝非法实例配置：${instanceError.message}`);
      return { kind: 'rejected', error: instanceError };
    }
    let probed;
    try {
      probed = await probeInstance(optionsFor({
        pipe: pipePath,
        lockFile: lockPath,
        hello,
        readLock,
        probeHealth,
        retry: 0,
      }));
    } catch (error) {
      warn(`[mcp] 管道 hello 失败：${errorMessage(error)}`);
      return { kind: 'none' };
    }
    if (probed.outcome === 'rejected') {
      warn(`[mcp] 主机端点拒绝附着：${probed.code} ${probed.message}`);
      return {
        kind: 'rejected',
        error: {
          code: probed.code,
          message: probed.message,
          ...(probed.details === undefined ? {} : { details: probed.details }),
        },
      };
    }
    if (probed.outcome !== 'attach') return { kind: 'none' };
    const answer = probed.hello;
    if (answer === null || answer === undefined || answer.state !== 'running' || !Number.isInteger(answer.pid)) {
      return { kind: 'none' };
    }
    const discoveryFile = typeof answer.discoveryFile === 'string' && answer.discoveryFile !== ''
      ? answer.discoveryFile
      : undefined;
    let discovery = discoveryFile === undefined
      ? null
      : await readDiscovery(discoveryFile, optionsFor({ attempts: 1 }));
    if (discovery === null) discovery = await findDiscoveryForPid(resolvedDirectory, answer.pid);
    if (discovery === null) {
      warn('[mcp] 主机在管道上，但没有可用的发现文件');
      return { kind: 'none' };
    }
    const checked = await waitForHost(optionsFor({
      url: discovery.url,
      hello: answer,
      ...(discoveryFile === undefined ? {} : { discoveryFile }),
      mustRegister: true,
      probeHealth,
    }));
    if (checked.ok === false) {
      warn(`[mcp] 主机未通过就绪三证：${checked.error.code} ${checked.error.message}`);
      if (checked.error.code === 'host/protocol-mismatch') {
        return { kind: 'rejected', error: checked.error };
      }
      return { kind: 'none' };
    }
    const found = linkOf({
      url: discovery.url,
      token: discovery.token,
      pid: checked.hello.pid,
      protocol: checked.hello.protocol,
      devSessionModelVersion: checked.hello.devSessionModelVersion,
    });
    if (found === null) {
      warn('[mcp] 主机 protocol/devSessionModelVersion 与代理不一致');
      return {
        kind: 'rejected',
        error: {
          code: 'host/protocol-mismatch',
          message: '主机 protocol/devSessionModelVersion 与代理不一致',
          details: { reason: 'protocol-mismatch' },
        },
      };
    }
    return { kind: 'found', link: found };
  }

  async function discover() {
    const result = await discoverDetailed();
    return result.kind === 'found' ? result.link : null;
  }

  /** 一次启动尝试：`--shell=auto`；失败码按 §4.7 的错误映射表换面。 */
  async function launchHost() {
    if (instanceError !== null) {
      warn(`[mcp] 拒绝非法实例配置：${instanceError.message}`);
      return launchFailure(instanceError);
    }
    launched = true;
    warn('[mcp] 主机没有在运行，按 --shell=auto 尝试启动一次');
    let acquired;
    try {
      acquired = await acquireInstance(optionsFor({
        pipe: pipePath,
        lockFile: lockPath,
        shellMode: 'auto',
        spawn: spawn ?? buildHostSpawn({ env, instance: resolvedInstance }),
        hello,
        readLock,
        probeHealth,
        now,
        mustRegister: true,
        warn,
        ...(settle === undefined ? {} : { settle }),
      }));
    } catch (error) {
      // spawn 本身抛错（EPERM、找不到 node）：这也是一次“已尝试启动但失败”，带原因回去。
      return failure(
        'host-launch-failed',
        `${LAUNCH_FAILED_PREFIX}${errorMessage(error)}`,
        { details: { reason: 'spawn' } },
      );
    }
    if (acquired.ok === false) return launchFailure(acquired.error);
    if (acquired.hello?.protocol !== undefined && acquired.hello.protocol !== PROTOCOL_VERSION) {
      return launchFailure({
        code: 'host/protocol-mismatch',
        message: `主机 protocol 是 ${acquired.hello.protocol}，启动器要 ${PROTOCOL_VERSION}`,
        details: { reason: 'protocol-mismatch', protocol: acquired.hello.protocol, expected: PROTOCOL_VERSION },
      });
    }
    if (acquired.hello?.devSessionModelVersion !== undefined
      && acquired.hello.devSessionModelVersion !== DEV_SESSION_MODEL_VERSION) {
      return launchFailure({
        code: 'host/protocol-mismatch',
        message: `主机 devSessionModelVersion 是 ${acquired.hello.devSessionModelVersion}，启动器要 ${DEV_SESSION_MODEL_VERSION}`,
        details: {
          reason: 'dev-session-model-mismatch',
          devSessionModelVersion: acquired.hello.devSessionModelVersion,
          expected: DEV_SESSION_MODEL_VERSION,
        },
      });
    }
    const discoveryFile = typeof acquired.hello?.discoveryFile === 'string' && acquired.hello.discoveryFile !== ''
      ? acquired.hello.discoveryFile
      : undefined;
    let discovery = acquired.discovery ?? null;
    if (discovery === null && discoveryFile !== undefined) {
      discovery = await readDiscovery(discoveryFile, optionsFor({ attempts: 2 }));
    }
    if (discovery === null) discovery = await findDiscoveryForPid(resolvedDirectory, acquired.pid);
    if (discovery === null) {
      return launchFailure({
        code: 'host/start-failed',
        message: '主机回应正常，但发现文件缺失（起来了却没发通告）',
        details: { reason: 'no-discovery' },
      });
    }
    const checked = await waitForHost(optionsFor({
      url: discovery.url,
      hello: acquired.hello,
      ...(discoveryFile === undefined ? {} : { discoveryFile }),
      mustRegister: true,
      probeHealth,
    }));
    if (checked.ok === false) return launchFailure(checked.error);
    link = linkOf({
      url: discovery.url,
      token: discovery.token,
      pid: checked.hello.pid,
      protocol: checked.hello.protocol,
      devSessionModelVersion: checked.hello.devSessionModelVersion,
    });
    if (link === null) {
      return launchFailure({
        code: 'host/protocol-mismatch',
        message: '主机 protocol/devSessionModelVersion 与代理不一致',
        details: { reason: 'protocol-mismatch' },
      });
    }
    connectedOnce = true;
    spawnedChild = acquired.child ?? null;
    warn(`[mcp] 主机已就绪（pid ${link.pid}）`);
    return { ok: true, ...link };
  }

  /**
   * 启动失败的码只在这里换面：`host/start-failed` / `host/start-timeout` → `host-launch-failed`
   * （v4-H：主机面与 MCP 面各叫各的），`host/not-running` → MCP 稳定码 `host-not-running`
   * （§4.7 错误映射表第一行）；details 与 stderr 尾行原样带回，别的 host/* 原样透传。
   */
  function launchFailure(error) {
    const mapped = mcpError(error);
    const source = typeof mapped.message === 'string' ? mapped.message : '未知原因';
    const baseDetails = mapped.details !== null && typeof mapped.details === 'object' ? mapped.details : undefined;
    if (mapped.code === 'host/not-running') {
      return failure('host-not-running', `${LAUNCH_ATTEMPTED_MESSAGE}（${source}）`, baseDetails === undefined ? {} : { details: baseDetails });
    }
    if (mapped.code === 'host/protocol-mismatch') {
      return failure('host-launch-failed', `${LAUNCH_FAILED_PREFIX}${source}`, {
        details: { ...(baseDetails ?? {}), reason: baseDetails?.reason ?? 'protocol-mismatch', hostCode: 'host/protocol-mismatch' },
      });
    }
    const details = baseDetails === undefined ? {} : { details: baseDetails };
    const code = typeof mapped.code === 'string' ? mapped.code : 'host-launch-failed';
    const message = code === 'host-launch-failed' ? `${LAUNCH_FAILED_PREFIX}${source}` : source;
    return failure(code, message, details);
  }

  /** 并发共享同一次拉起：第二个调用者等的是同一个 Promise，不会再 spawn 一个。 */
  function launchOnce() {
    if (launchInFlight === null) {
      launchInFlight = launchHost().finally(() => { launchInFlight = null; });
    }
    return launchInFlight;
  }

  /** 拿到一个可用连接：已有缓存 → 发现 → （只允许时）拉起一次。 */
  async function ensureLink() {
    if (instanceError !== null) {
      warn(`[mcp] 拒绝非法实例配置：${instanceError.message}`);
      return launchFailure(instanceError);
    }
    if (link !== null) return { ok: true, ...link };
    if (launchInFlight !== null) return launchInFlight;
    const found = await discoverDetailed();
    if (found.kind === 'found') {
      link = found.link;
      connectedOnce = true;
      return { ok: true, ...found.link };
    }
    if (found.kind === 'rejected') return launchFailure(found.error);
    // 发现期间别的调用已经起了一次拉起：挂到同一次上，绝不再 spawn（并发共享一次拉起）。
    if (launchInFlight !== null) return launchInFlight;
    // 已经连上过或已经拉过一次：再失败只回 host-not-running，不再拉第二个进程。
    if (launched || connectedOnce) return notRunning();
    return launchOnce();
  }

  /** pid + protocol + devSessionModelVersion 都符合才叫 live；state 若给了也必须是 running。 */
  const liveOk = (probe, target) => probe.alive === true
    && Number.isInteger(target.pid)
    && probe.pid === target.pid
    && probe.protocol === PROTOCOL_VERSION
    && probe.devSessionModelVersion === DEV_SESSION_MODEL_VERSION
    && (target.protocol === undefined || target.protocol === PROTOCOL_VERSION)
    && (target.devSessionModelVersion === undefined || target.devSessionModelVersion === DEV_SESSION_MODEL_VERSION)
    && (probe.state === undefined || probe.state === 'running');

  /**
   * `serial_status` 专用：先探活再报 running（§4.7 第四条）。
   *
   * 发现/拉起走与其它工具同一条 `ensureLink`，但回包前必须再从 `/health` 拿到 pid + protocol；
   * 拿不到就不报 running——即便 `host.status` 自己说 running，也不认。
   */
  async function ensureLiveLink() {
    const ensured = await ensureLink();
    if (ensured.ok !== true) return ensured;
    const first = await probeLive(ensured.url);
    if (liveOk(first, ensured)) return { ...ensured, probe: first };
    warn('[mcp] /health 没有给出 pid + protocol 的活证，serial_status 不报 running');
    forget();
    const again = await discover();
    if (again !== null) {
      const probe = await probeLive(again.url);
      if (liveOk(probe, again)) {
        link = again;
        connectedOnce = true;
        return { ok: true, ...again, probe };
      }
    }
    return notRunning();
  }

  /**
   * 一次尝试：拿连接 → 拿项目级令牌 → `POST /rpc`。
   *
   * 失败统一成三种 `kind`：`refused`（本层拒绝：没主机/注册被拒）、`unreachable`（主机死了）、
   * `response`（主机回了契约信封，领域结果）。
   */
  async function attempt(toolName, request, project, signal = null, deadlineMs = undefined) {
    const target = toolName === 'serial_status' ? await ensureLiveLink() : await ensureLink();
    if (target.ok !== true) return { kind: 'refused', error: target.error };
    const usedHost = {
      url: target.url,
      token: target.token,
      pid: target.pid,
      protocol: target.protocol,
      devSessionModelVersion: target.devSessionModelVersion,
    };
    const pass = await acquireProjectToken(target, project);
    if (pass.ok !== true) return { kind: 'refused', error: pass.error, usedHost };
    // §8.1：debug.* 不进入公开 /rpc 动作面；MCP 工具经 /mcp 的 tools/call 进入同一个 Host 服务。
    // 租约从取得令牌（含注册返回前的等待者计数）一直占用到调用收尾，LRU/关闭不得提前注销。
    const options = deadlineMs === undefined ? { signal } : { signal, deadlineMs };
    try {
      const hostMcpTool = toolName.startsWith('debug_') || extensionToolEntry(toolName) !== null;
      const outcome = hostMcpTool
        ? await client.mcp({ url: target.url, token: pass.token }, toolName, request.params, options)
        : await client.rpc({ url: target.url, token: pass.token }, request.action, request.params, options);
      return { ...outcome, usedHost, usedToken: pass.token };
    } finally {
      pass.release();
    }
  }

  /**
   * 一次工具调用落到主机。
   *
   * `host/unauthorized` 先**重读发现文件**再判定：
   * - 同一 Host 实例（URL/root token/pid/协议代次一致）：只是本次调用的项目令牌失效
   *   （例如 Host 空闲租约清扫），仅剔除该令牌与对应注册记录，保留其他项目的有效令牌、
   *   在途请求/注册与发现选择；
   * - Host 确实重启过（身份变化）：按 §4.1 清全部项目缓存与注册，重新注册后再试一次。
   * 两种情况都只重试一次，绝不进循环（U20 评审 N2 的接手点）。
   *
   * @param {string} toolName
   * @param {{ action: string, params: object }} request
   * @param {string} project
   * @param {boolean} [retried]
   */
  async function exchange(toolName, request, project, retried = false, signal = null, deadlineMs = undefined) {
    if (signal?.aborted === true) return cancelledResult({ reason: 'caller' });
    const outcome = await attempt(toolName, request, project, signal, deadlineMs);
    // F2：取消/期限不是"主机死了"——不能折成 host-not-running，否则调用方会以为连不上而重拉。
    if (outcome.kind === 'cancelled') return cancelledResult({ reason: 'caller' });
    if (outcome.kind === 'deadline') return deadlineExceededResult();
    if (outcome.kind === 'unreachable') {
      // 主机在拿连接之后死掉：清缓存，但绝不第二次拉起（R9）。
      forget();
      return notRunning();
    }
    const result = outcome.kind === 'refused' ? { ok: false, error: outcome.error } : outcome.result;
    if (!tokenExpired(outcome) || retried) return result;
    const failedHost = outcome.usedHost ?? link;
    const found = await discover();
    if (found === null) {
      if (failedHost !== null && failedHost !== undefined && outcome.usedToken !== undefined) {
        invalidateProjectToken(failedHost.url, project, outcome.usedToken);
      }
      warn('[mcp] 令牌失效，但重读发现文件没有找回主机');
      return result;
    }
    const sameHost = sameHostInstance(failedHost, found);
    if (!sameHost) {
      // 并发调用同时撞上重启时，可能已有另一笔调用清过旧代并切到新 Host；此时不能再次
      // forget() 掉它刚注册的新令牌，只定向剔除本次失败调用使用的旧令牌。
      if (sameHostInstance(link, found)) {
        if (outcome.usedToken !== undefined) {
          invalidateProjectToken(failedHost.url, project, outcome.usedToken);
        }
      } else {
        forget();
      }
    } else if (outcome.usedToken !== undefined) {
      invalidateProjectToken(failedHost.url, project, outcome.usedToken);
    }
    link = found;
    connectedOnce = true;
    if (sameHost) {
      warn(`[mcp] 项目令牌失效（同一主机实例），仅刷新该令牌并重新注册（pid ${found.pid}）`);
    } else {
      warn(`[mcp] 令牌失效（主机重启过），已重读发现文件并重新注册（pid ${found.pid}）`);
    }
    return exchange(toolName, request, project, true, signal, deadlineMs);
  }

  return Object.freeze({
    /**
     * 一次工具调用 → 主机 `/rpc` 的 `{ok, value}` / `{ok:false, error}`（与主机信封同形）。
     * 参数校验不在这里：工具层已经用 `toolArgumentProblem` 拒过，不落主机。
     *
     * @param {string} toolName
     * @param {Record<string, unknown>} [args]
     * @param {{ signal?: AbortSignal | null }} [options]
     */
    async callTool(toolName, args = {}, options = {}) {
      // 关闭开始后不再接收新调用；已在飞（含等待注册返回 / 已拿令牌未发 RPC）的调用由 dispose 等完。
      if (closing) return notRunning();
      activeCalls += 1;
      try {
        const source = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
        const projectProblem = mcpProjectKeyProblem(source.project);
        if (projectProblem !== null) {
          const missing = !Object.hasOwn(source, 'project')
            || source.project === undefined
            || source.project === null;
          return failure(
            'tool/invalid-arguments',
            missing ? 'missing required argument project' : `project: ${projectProblem}`,
          );
        }
        const project = projectOf(source);
        if (project === null) return failure('tool/invalid-arguments', 'project: projectKey must be a non-empty string');
        if (allowSet.size > 0 && !allowSet.has(project)) {
          return failure('session/scope-required', `project is not allowed by the proxy allowlist: ${project}`);
        }
        const debugTool = toolName.startsWith('debug_');
        const extension = extensionToolEntry(toolName);
        // debug 与扩展模块工具走 /mcp：/rpc 只保留既有公开动作面。参数仍做同样的身份剥离。
        const request = extension !== null
          ? { action: null, params: withoutIdentity(source) }
          : debugTool
            ? { action: rpcRequest(toolName, withoutIdentity(source)).action, params: withoutIdentity(source) }
            : rpcRequest(toolName, withoutIdentity(source));
        const deadlineMs = operationDeadlineMs(source);
        const result = await exchange(toolName, request, project, false, options?.signal ?? null, deadlineMs);
        if (toolName !== 'serial_status' || result.ok !== true) return result;
        const value = result.value !== null && typeof result.value === 'object' ? result.value : {};
        // 第三阶段跨周期报告：带 asOf/cycles/devices 的报告原样透传（不加宿主路径，不丢字段）。
        if (Object.hasOwn(value, 'asOf') || Object.hasOwn(value, 'cycles') || Object.hasOwn(value, 'devices')) {
          return { ok: true, value: { ...value } };
        }
        // §4.7 结果映射：`{ok, host:{running}, sessions}`；running 由 ensureLiveLink 的 /health 探活担保。
        return {
          ok: true,
          value: { host: { running: true }, sessions: Array.isArray(value.sessions) ? value.sessions : [] },
        };
      } finally {
        activeCalls -= 1;
        if (activeCalls === 0) for (const resolve of idleWaiters.splice(0)) resolve();
      }
    },
    /** MCP `initialize.clientInfo`：agent 身份的最后一档（§4.7），第一次工具调用前到达。 */
    noteClientInfo(info) {
      const name = textOf(info?.name);
      if (name !== null) clientName = name;
    },
    /** 供测试与诊断观察：这一次进程是否已经尝试过拉起。 */
    launched: () => launched,
    /** 供测试与诊断观察：当前注销跟踪的映射/队列/在途与项目缓存数量。 */
    revocationStats: () => ({
      tracked: registrations.size,
      queued: revokeQueue.length,
      active: revokeActive,
      cached: tokenCache.size,
    }),
    /** 供测试与诊断观察：当前在飞项目注册数与等待者数量。 */
    registrationStats: () => ({
      inFlight: tokenInFlight.size,
      waiters: [...tokenInFlight.values()].reduce((total, entry) => total + entry.waiters, 0),
    }),
    /** 直连已运行 Host 的入口（子进程测试/诊断用）：跳过发现与拉起，仍走项目令牌注册。 */
    primeLink(target) {
      link = linkOf({
        url: target.url,
        token: target.token,
        pid: target.pid ?? pid,
        protocol: target.protocol ?? PROTOCOL_VERSION,
        devSessionModelVersion: target.devSessionModelVersion ?? DEV_SESSION_MODEL_VERSION,
      });
      if (link !== null) connectedOnce = true;
      return link !== null;
    },
    /**
     * 进程退出前收尾：不打断已拉起的主机，只释放本进程持有的管道与连接池。
     *
     * 重复调用共享同一次收尾：先等在关闭开始前已进入的调用全部收尾（尚未返回的注册、已取得
     * 注册但尚未发起 RPC、在飞 RPC 都算），在途结束前不提前注销；随后等待在飞注销结果，并在
     * 关闭预算内对仍未确认释放的注册按原 Host URL 补试（受每条累计尝试/并发/待处理上限与
     * 剩余预算约束，未确认不当作成功）；最后才释放管道与连接池。
     */
    dispose() {
      if (disposePromise !== null) return disposePromise;
      closing = true;
      disposePromise = (async () => {
        while (activeCalls > 0) await new Promise((resolve) => idleWaiters.push(resolve));
        // 注销预算从在途调用全部收尾之后才开始计时：晚完成的调用仍享有完整首次注销预算。
        revokeCloseDeadlineAt = Date.now() + CLOSE_REVOKE_BUDGET_MS;
        await drainRevocations();
        // 关闭收尾完成后不再重试：一并释放未确认记录的映射/队列/缓存引用，不当作已释放。
        registrations.clear();
        revokeQueue.length = 0;
        tokenCache.clear();
        tokenInFlight.clear();
        if (spawnedChild !== null) {
          try { spawnedChild.unref(); } catch {}
          for (const stream of [spawnedChild.stdout, spawnedChild.stderr]) {
            try { stream?.destroy?.(); } catch {}
          }
          spawnedChild = null;
        }
        if (closeGlobalDispatcher) {
          const dispatcher = globalThis[Symbol.for('undici.globalDispatcher.1')];
          try { await dispatcher?.close?.(); } catch {}
        }
      })();
      return disposePromise;
    },
  });
}

/**
 * 丢掉工具参数里的自报身份字段（§5.4.2）：`projectKey`/`agent`/`scope` 不进 `/rpc`；
 * 显式 `project` 保留给 `rpcRequest` 映射为 `params.projectKey` 提示。
 *
 * @param {unknown} args
 */
function withoutIdentity(args) {
  const params = args !== null && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  for (const name of IDENTITY_ARGUMENTS) delete params[name];
  return params;
}

const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/**
 * 一条 JSON-RPC 消息 → 一条响应（通知返回 null）。stdio 协议部分逐行搬自 v0 的
 * `mcp-server:scripts/mcp-server.mjs`，只把适配层换成 `host.callTool`。
 *
 * @param {{ host: { callTool: Function } }} options
 */
export function createMcpServer({ host, policy = undefined, env = undefined, now = Date.now } = {}) {
  if (host === null || typeof host !== 'object' || typeof host.callTool !== 'function') {
    throw new TypeError('the MCP proxy needs a host link with callTool()');
  }
  const resolvedPolicy = policy !== null && policy !== undefined
    ? normalizeDeploymentPolicy(policy)
    : deploymentPolicyFromEnv(env ?? process.env);
  /** Instance-owned cursor store: cursors are isolated per MCP proxy instance. */
  const catalogCursors = createCatalogCursorStore();
  /** JSON-RPC 请求号 → 这次工具调用的 AbortController（F2：notifications/cancelled 传播）。 */
  const inflight = new Map();

  const extensionResult = (id, result) => {
    if (result?.ok === true) {
      const value = result.value !== null && typeof result.value === 'object' && !Array.isArray(result.value)
        ? result.value
        : { value: result.value };
      return reply(id, {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, ...value }) }],
      });
    }
    if (result?.jsonRpcErrorCode === -32602) {
      return reply(id, {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: {
              code: EXTENSION_UNSUPPORTED_CODE,
              message: 'Host does not support extension tools (older Host)',
              details: { reason: 'extension-unsupported', hostCode: -32602 },
            },
          }),
        }],
        isError: true,
      });
    }
    const { ok: _ok, jsonRpcErrorCode: _code, ...rest } = result !== null && typeof result === 'object' ? result : {};
    return reply(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, ...rest }) }],
      isError: true,
    });
  };

  async function callExtensionTool(id, extension, args) {
    const controller = new AbortController();
    const trackable = id !== undefined && id !== null;
    if (trackable) inflight.set(id, controller);
    try {
      // No local schema validation: the Host is the single authoritative validator
      // for extension-family calls even when the client never listed tools first.
      return extensionResult(id, await host.callTool(extension.name, args, { signal: controller.signal }));
    } finally {
      if (trackable && inflight.get(id) === controller) inflight.delete(id);
    }
  }

  async function callTool(id, params) {
    const args = params?.arguments ?? {};
    const name = toolNameOf(params);
    if (name === null) return rpcError(id, JSONRPC_INVALID_PARAMS, INVALID_TOOL_NAME_MESSAGE);
    const tool = TOOLS.find((entry) => entry.name === name);
    if (tool === undefined) {
      const extension = extensionToolEntry(name);
      if (extension === null) return rpcError(id, JSONRPC_INVALID_PARAMS, `unknown tool ${name}`);
      if (resolvedPolicy[extension.policyKey] !== true) {
        return extensionResult(id, {
          ok: false,
          error: {
            code: 'mcp/module-disabled',
            message: `MCP module ${extension.moduleId} is disabled in the deployment policy`,
            details: { reason: 'module-disabled', module: extension.moduleId, tool: extension.name },
          },
        });
      }
      return callExtensionTool(id, extension, args);
    }
    const argFailure = toolArgumentFailure(tool, args);
    if (argFailure !== null) {
      // 参数错在工具层直接拒，不落主机（§4.7 错误表最后一行），并保留 debug 五工具结构化字段。
      return reply(id, mcpResult(argFailure, tool.name));
    }
    const controller = new AbortController();
    const trackable = id !== undefined && id !== null;
    if (trackable) inflight.set(id, controller);
    try {
      return reply(id, mcpResult(await host.callTool(tool.name, args, { signal: controller.signal }), tool.name));
    } finally {
      if (trackable && inflight.get(id) === controller) inflight.delete(id);
    }
  }

  return async function handle(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return rpcError(null, -32600, 'invalid request');
    }
    const isRequest = Object.hasOwn(message, 'id');
    const { id, method, params } = message;
    if (typeof method !== 'string') return isRequest ? rpcError(id, -32600, 'invalid request: missing method') : null;
    switch (method) {
      case 'initialize':
        // `clientInfo.name` 是 agent 身份的最后一档（§4.7：flag > env > clientInfo.name）。
        host.noteClientInfo?.(params?.clientInfo);
        return reply(id, initializeResult(params));
      case 'ping':
        return isRequest ? reply(id, {}) : null;
      case 'tools/list': {
        const page = toolsListPage({
          cursor: params?.cursor,
          policy: resolvedPolicy,
          now: now(),
          cursorStore: catalogCursors,
        });
        if (!page.ok) return rpcError(id, JSONRPC_INVALID_PARAMS, page.error.message);
        return reply(id, page.result);
      }
      case 'tools/call':
        return callTool(id, params);
      case 'notifications/cancelled': {
        // F2：MCP 标准的取消通知。只 abort 对应请求；主机侧断连后按操作类别收尾。
        const controller = inflight.get(params?.requestId);
        if (controller !== undefined) controller.abort();
        return null;
      }
      default:
        // 其余通知（initialized / progress）一律静默吸收，未知请求才报错。
        return isRequest && !method.startsWith('notifications/') ? rpcError(id, -32601, `unknown method ${method}`) : null;
    }
  };
}

/**
 * stdio 传输：按行切 JSON-RPC 消息（MCP 的 stdio 是换行分隔，不是 Content-Length 分帧）。
 *
 * stdout 只允许承载协议消息；所有诊断都走 stderr，否则 agent 侧会解析失败。
 *
 * @param {{ host: object, input?: object, output?: object, stderr?: object }} options
 */
export function createStdioServer({
  host,
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  policy = undefined,
  env = undefined,
  now = Date.now,
} = {}) {
  const handle = createMcpServer({ host, policy, env, now });
  const diagnose = (message) => {
    try {
      stderr.write(`${message}\n`);
    } catch {
      // 诊断写不出去不能反过来打断协议。
    }
  };
  const inflight = new Set();
  const waiting = [];
  let ended = false;

  const send = (response) => {
    if (response !== null) output.write(`${JSON.stringify(response)}\n`);
  };
  const settleIfIdle = () => {
    if (ended && inflight.size === 0) for (const resolve of waiting.splice(0)) resolve();
  };
  const track = (id, task) => {
    inflight.add(task);
    task
      .then(send, (error) => send(rpcError(id ?? null, -32603, errorMessage(error))))
      .finally(() => {
        inflight.delete(task);
        settleIfIdle();
      });
  };

  let buffer = '';
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        diagnose('[mcp] 收到一行不是 JSON，回 -32700');
        send(rpcError(null, -32700, 'parse error'));
        continue;
      }
      track(message?.id, Promise.resolve(handle(message)));
    }
  });
  // stdin 结束（被重定向成文件时就是 EOF）后先把在飞请求做完再退出，别截断响应。
  input.on('end', () => {
    ended = true;
    settleIfIdle();
  });

  return { handle, done: new Promise((resolve) => { waiting.push(resolve); settleIfIdle(); }) };
}

/**
 * 子进程 stdio 代理入口（供 G5 契约测试与子进程模式共用）：
 * 支持 `--url=http://127.0.0.1:<port> --root-token=<token>` 直连已运行的 Host（跳过管道发现/拉起），
 * 同样走 `createStdioServer` + `createHostLink` + `client.rpc` / `client.mcp`。
 */
export async function runStdioProxyProcess({
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  env = process.env,
  argv = process.argv.slice(2),
} = {}) {
  const argValue = (name) => {
    const index = argv.indexOf(name);
    return index !== -1 ? argv[index + 1] : undefined;
  };
  const url = argValue('--url') ?? env.SKYLIGHT_MCP_HOST_URL ?? null;
  const rootToken = argValue('--root-token') ?? env.SKYLIGHT_MCP_ROOT_TOKEN ?? null;
  const pid = Number(argValue('--pid') ?? env.SKYLIGHT_MCP_HOST_PID ?? process.pid);
  const host = createHostLink({ env, closeGlobalDispatcher: true });
  if (url && rootToken && typeof host.primeLink === 'function') {
    host.primeLink({ url, token: rootToken, pid });
  }
  const server = createStdioServer({ host, input, output, stderr, env });
  // stdin 结束且响应写完后退出：先释放连接池与本进程持有的主机管道，再让事件循环自然清空。
  const finish = async (code) => {
    process.exitCode = code;
    try { await host.dispose?.(); } catch {}
    await new Promise((resolve) => { output.write('', resolve); });
  };
  server.done.then(() => finish(0), (error) => {
    stderr.write(`${errorMessage(error)}\n`);
    finish(1);
  });
  return server;
}

const invokedDirectly = process.argv[1] !== undefined
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  runStdioProxyProcess().catch((error) => {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
