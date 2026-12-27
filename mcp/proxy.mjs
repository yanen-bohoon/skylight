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
  toolArgumentProblem,
} from '../host/mcp-face.js';
import { probeHostHealth, resolveHostDirectory, resolveLockPaths } from '../app/announce.mjs';
import { findDiscoveryForPid, readDiscovery, waitForHost } from '../app/launch.mjs';
import { acquireInstance, buildHostSpawn, helloOnPipe } from '../app/lock.mjs';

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
export function createHostLink({
  directory = resolveHostDirectory(),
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
  project: legacyProject,
  agent,
  allowProjects,
  argv = process.argv.slice(2),
  env = process.env,
  pid = process.pid,
  initialLink = null,
} = {}) {
  const paths = resolveLockPaths({ directory });
  const pipePath = pipe ?? paths.pipe;
  const lockPath = lockFile ?? paths.lockFile;

  /** 旧 `--project`（或旧调用传的 project 选项）只告警忽略：项目只来自工具参数 `project`。 */
  if (hasFlag(argv, '--project') || (legacyProject !== undefined && legacyProject !== null)) {
    warn('[mcp] 忽略旧 --project 配置：MCP 工具调用必须显式传 project 参数');
  }
  const allowSet = allowProjectsOf({ argv, env, allowProjects });
  const agentFlag = agent ?? flagValue(argv, '--agent-name');
  /** MCP `initialize.clientInfo.name`：agent 的最后一档，initialize 到了才知道。 */
  let clientName = null;

  let link = null;
  /** 项目级令牌缓存 `url + '\0' + project → token`（Map 插入序当 LRU）；主机换了整体作废。 */
  const tokenCache = new Map();
  /** 按项目去重的在飞注册 Promise，避免并发调用重复注册，也不阻塞其它项目。 */
  const tokenInFlight = new Map();
  /** 缓存代数：forget() 递增，旧代在飞注册完成后不得回填新缓存。 */
  let cacheEpoch = 0;
  /**
   * 释放一把不再使用的项目级令牌（本地 LRU 淘汰 / 正常退出）：best-effort 通知主机走
   * 同一条可信注销路径回收注册、占用与发现选择；只注销这一把令牌，失败不抛不阻塞。
   */
  function releaseToken(url, token) {
    if (typeof token !== 'string' || token === '' || typeof client?.revoke !== 'function') return Promise.resolve();
    try {
      return Promise.resolve(client.revoke({ url, token })).then(() => {}, () => {});
    } catch {
      return Promise.resolve();
    }
  }
  /** 每把令牌的在飞请求数：被 LRU 淘汰但仍有请求在飞的令牌延后注销，不打断自己的在途操作。 */
  const tokenUses = new Map();
  /** 已淘汰、等在飞请求收尾后再注销的令牌 → 所属主机 URL。 */
  const deferredRelease = new Map();
  function beginTokenUse(token) {
    if (typeof token !== 'string' || token === '') return;
    tokenUses.set(token, (tokenUses.get(token) ?? 0) + 1);
  }
  function endTokenUse(token) {
    if (typeof token !== 'string' || token === '') return;
    const remaining = (tokenUses.get(token) ?? 0) - 1;
    if (remaining > 0) {
      tokenUses.set(token, remaining);
      return;
    }
    tokenUses.delete(token);
    if (deferredRelease.has(token)) {
      const url = deferredRelease.get(token);
      deferredRelease.delete(token);
      void releaseToken(url, token);
    }
  }
  function retireToken(url, token) {
    if (typeof token !== 'string' || token === '') return;
    if ((tokenUses.get(token) ?? 0) > 0) {
      deferredRelease.set(token, url);
      return;
    }
    void releaseToken(url, token);
  }
  let launched = false;
  let launchInFlight = null;
  let connectedOnce = false;
  let spawnedChild = null;

  const optionsFor = (extra) => ({ ...extra, ...(sleep === undefined ? {} : { sleep }) });

  const notRunning = () => failure('host-not-running', NOT_RUNNING_MESSAGE);

  /**
   * 换某项目的项目级令牌（§5.4.2）：同一连接同一项目只注册一次，并发共享同一在飞 Promise；
   * 不同项目各自注册、互不阻塞。root token 只用于 `/client/register`，绝不交给 `/rpc`。
   */
  function ensureProjectToken(target, project) {
    const key = `${target.url}\0${project}`;
    if (tokenCache.has(key)) {
      const token = tokenCache.get(key);
      tokenCache.delete(key);
      tokenCache.set(key, token);
      return Promise.resolve({ ok: true, token });
    }
    const pending = tokenInFlight.get(key);
    if (pending !== undefined) return pending;
    const epoch = cacheEpoch;
    const promise = client.register({
      url: target.url,
      rootToken: target.token,
      project,
      agent: resolveAgent({ flag: agentFlag, env, clientInfoName: clientName }),
      pid,
    }).then((registered) => {
      if (registered.ok !== true) {
        warn(`[mcp] /client/register 被拒：${registered.error?.code} ${registered.error?.message ?? ''}`);
        return registered;
      }
      if (epoch === cacheEpoch && typeof registered.token === 'string' && registered.token !== '') {
        tokenCache.set(key, registered.token);
        const evicted = [];
        while (tokenCache.size > TOKEN_CACHE_LIMIT) {
          const oldest = tokenCache.keys().next().value;
          if (oldest === undefined) break;
          const token = tokenCache.get(oldest);
          tokenCache.delete(oldest);
          if (typeof token === 'string' && token !== '') {
            const cut = oldest.indexOf('\0');
            evicted.push({ url: cut >= 0 ? oldest.slice(0, cut) : target.url, token });
          }
        }
        for (const item of evicted) retireToken(item.url, item.token);
      }
      return registered;
    }).finally(() => {
      if (tokenInFlight.get(key) === promise) tokenInFlight.delete(key);
    });
    tokenInFlight.set(key, promise);
    return promise;
  }

  /** 清掉"这一台主机上的一切"：连接与全部项目令牌一起作废（主机重启即全部失效）。 */
  function forget() {
    link = null;
    cacheEpoch += 1;
    tokenCache.clear();
    tokenInFlight.clear();
    deferredRelease.clear();
  }

  /** 主机回的 `host/unauthorized`：信封里的码，或 401 无信封被客户端归一成的同一个码。 */
  const tokenExpired = (outcome) => (outcome.kind === 'refused'
    ? outcome.error?.code === 'host/unauthorized'
    : outcome.result?.ok === false && outcome.result?.error?.code === 'host/unauthorized');

  /**
   * 只读发现：管道 hello（L1）→ 发现文件（L5）→ 就绪三证（L4）。
   * 任何一步不成立都返回 null——对调用方只有“能连”与“连不上”两种答案，细节写 stderr。
   */
  async function discover() {
    let answer;
    try {
      answer = await hello(pipePath);
    } catch (error) {
      warn(`[mcp] 管道 hello 失败：${errorMessage(error)}`);
      return null;
    }
    if (answer === null || answer === undefined || answer.state !== 'running' || !Number.isInteger(answer.pid)) {
      return null;
    }
    const discoveryFile = typeof answer.discoveryFile === 'string' && answer.discoveryFile !== ''
      ? answer.discoveryFile
      : undefined;
    let discovery = discoveryFile === undefined
      ? null
      : await readDiscovery(discoveryFile, optionsFor({ attempts: 1 }));
    if (discovery === null) discovery = await findDiscoveryForPid(directory, answer.pid);
    if (discovery === null) {
      warn('[mcp] 主机在管道上，但没有可用的发现文件');
      return null;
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
      return null;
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
      return null;
    }
    return found;
  }

  /** 一次启动尝试：`--shell=auto`；失败码按 §4.7 的错误映射表换面。 */
  async function launchHost() {
    launched = true;
    warn('[mcp] 主机没有在运行，按 --shell=auto 尝试启动一次');
    let acquired;
    try {
      acquired = await acquireInstance(optionsFor({
        pipe: pipePath,
        lockFile: lockPath,
        shellMode: 'auto',
        spawn: spawn ?? buildHostSpawn(),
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
    const discoveryFile = typeof acquired.hello?.discoveryFile === 'string' && acquired.hello.discoveryFile !== ''
      ? acquired.hello.discoveryFile
      : undefined;
    let discovery = acquired.discovery ?? null;
    if (discovery === null && discoveryFile !== undefined) {
      discovery = await readDiscovery(discoveryFile, optionsFor({ attempts: 2 }));
    }
    if (discovery === null) discovery = await findDiscoveryForPid(directory, acquired.pid);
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
    const details = mapped.details === undefined ? {} : { details: mapped.details };
    if (mapped.code === 'host/not-running') {
      return failure('host-not-running', `${LAUNCH_ATTEMPTED_MESSAGE}（${source}）`, details);
    }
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
    if (link !== null) return { ok: true, ...link };
    if (launchInFlight !== null) return launchInFlight;
    const found = await discover();
    if (found !== null) {
      link = found;
      connectedOnce = true;
      return { ok: true, ...found };
    }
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
    const pass = await ensureProjectToken(target, project);
    if (pass.ok !== true) return { kind: 'refused', error: pass.error };
    // §8.1：debug.* 不进入公开 /rpc 动作面；MCP 工具经 /mcp 的 tools/call 进入同一个 Host 服务。
    const options = deadlineMs === undefined ? { signal } : { signal, deadlineMs };
    beginTokenUse(pass.token);
    try {
      if (toolName.startsWith('debug_')) {
        return await client.mcp({ url: target.url, token: pass.token }, toolName, request.params, options);
      }
      return await client.rpc({ url: target.url, token: pass.token }, request.action, request.params, options);
    } finally {
      endTokenUse(pass.token);
    }
  }

  /**
   * 一次工具调用落到主机。
   *
   * `host/unauthorized` 说明主机重启过——两把令牌全失效（§4.1）。这时清缓存、**重读发现文件**
   * 拿新 root token、重新注册，再试一次；只重试一次，绝不进循环（U20 评审 N2 的接手点）。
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
    forget();
    const found = await discover();
    if (found === null) {
      warn('[mcp] 令牌失效，但重读发现文件没有找回主机');
      return result;
    }
    link = found;
    connectedOnce = true;
    warn(`[mcp] 令牌失效（主机重启过），已重读发现文件并重新注册（pid ${found.pid}）`);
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
      // debug 工具走 /mcp：/rpc 只保留既有 41 个公开动作面。参数仍做同样的身份剥离。
      const request = debugTool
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
    },
    /** MCP `initialize.clientInfo`：agent 身份的最后一档（§4.7），第一次工具调用前到达。 */
    noteClientInfo(info) {
      const name = textOf(info?.name);
      if (name !== null) clientName = name;
    },
    /** 供测试与诊断观察：这一次进程是否已经尝试过拉起。 */
    launched: () => launched,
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
    /** 进程退出前收尾：不打断已拉起的主机，只释放本进程持有的管道与连接池。 */
    async dispose() {
      // 正常退出：先注销本进程缓存的项目级令牌，让主机回收注册/占用/发现选择；
      // 每把令牌的等待都有上限，主机不在时连接失败会立即返回。
      const targets = [...tokenCache.entries()].map(([key, token]) => {
        const cut = key.indexOf('\0');
        return { url: cut >= 0 ? key.slice(0, cut) : '', token };
      });
      for (const [token, url] of deferredRelease) targets.push({ url, token });
      tokenCache.clear();
      deferredRelease.clear();
      await Promise.all(targets.map(({ url, token }) => releaseToken(url, token)));
      if (spawnedChild !== null) {
        try { spawnedChild.unref(); } catch {}
        for (const stream of [spawnedChild.stdout, spawnedChild.stderr]) {
          try { stream?.destroy?.(); } catch {}
        }
        spawnedChild = null;
      }
      const dispatcher = globalThis[Symbol.for('undici.globalDispatcher.1')];
      try { await dispatcher?.close?.(); } catch {}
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
export function createMcpServer({ host } = {}) {
  if (host === null || typeof host !== 'object' || typeof host.callTool !== 'function') {
    throw new TypeError('the MCP proxy needs a host link with callTool()');
  }
  /** JSON-RPC 请求号 → 这次工具调用的 AbortController（F2：notifications/cancelled 传播）。 */
  const inflight = new Map();

  async function callTool(id, params) {
    const args = params?.arguments ?? {};
    const tool = TOOLS.find((entry) => entry.name === params?.name);
    if (tool === undefined) return rpcError(id, -32602, `unknown tool ${String(params?.name)}`);
    const problem = toolArgumentProblem(tool, args);
    if (problem !== null) {
      // 参数错在工具层直接拒，不落主机（§4.7 错误表最后一行）。
      return reply(id, mcpResult(failure('tool/invalid-arguments', `${tool.name}: ${problem}`), tool.name));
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
      case 'tools/list':
        return reply(id, { tools: TOOLS });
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
} = {}) {
  const handle = createMcpServer({ host });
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
  const host = createHostLink({ env });
  if (url && rootToken && typeof host.primeLink === 'function') {
    host.primeLink({ url, token: rootToken, pid });
  }
  const server = createStdioServer({ host, input, output, stderr });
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
