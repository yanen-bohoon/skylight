/**
 * 主机自己的 HTTP/WS 服务器（§4.1 端点表）。
 *
 * 只做传输：监听 `127.0.0.1` 的临时端口（内核分配，实际端口只出现在发现文件里）、解析请求、
 * 挑令牌、把动作交给 `host/actions.js` 的分派器，再把结果包成 §4.1 的信封。路由知识只有五条：
 * `/health` 免 token、`/rpc` 要 token、`/mcp` 要 token（`?token=`）、`/client/register` 只认
 * root token、`/events` 是 WS upgrade（`?token=`）。
 * 占用/停止闸门由组合根注入的 `liveness` 决定，本文件只做传输与调用。
 *
 * `clientTokenOf(req)` 是**本文件内的纯读取辅助函数**（§4.1 v5-3）：只提取、不校验、不查表、
 * 不抛越权错，缺失返回 `undefined`。校验与解析交给 `client-registry.scopeOf()`，那是唯一授权点。
 *
 * L4：只 import L0–L3（外加 `ws` 这一个传输库，与 `host/stream.js` 的挂载方式相同）。
 */

import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEV_SESSION_MODEL_VERSION,
  ENDPOINTS,
  HOST_LISTEN_HOST,
  HOST_LISTEN_PORT,
  OPERATION_DEADLINE_HEADER,
  OPERATION_ID_HEADER,
  OPERATION_ID_MAX_CHARS,
  PROTOCOL_VERSION,
  TIMEOUTS,
  TOKEN_HEADER,
  TOKEN_QUERY,
  VALIDATION_FAILED_CODE,
} from './protocol.js';
import { benchAuditAction } from './bench-audit-actions.js';
import { failure, operationErrorMessage } from './operation-result.js';
import {
  initializeResult,
  mcpResult,
  rpcRequest,
  TOOLS,
  toolArgumentFailure,
} from './mcp-face.js';
import {
  BENCH_MCP_ERROR_CODES,
  BENCH_REJECTION_AUDIT_SYMBOL,
  benchToolArgumentFailure,
  parseBenchResolveArguments,
} from './bench-mcp-face.js';
import {
  INVALID_TOOL_NAME_MESSAGE,
  LEGACY_MCP_COMPATIBILITY_VERSION,
  createCatalogCursorStore,
  deploymentPolicyFromEnv,
  extensionToolEntry,
  normalizeDeploymentPolicy,
  toolNameOf,
  toolsListPage,
} from './mcp-catalog.js';
import { mcpProjectKeyProblem, resolveProjectKey, entryVisible, GLOBAL_SCOPE } from './project-scope.js';
import { registerChannelStream } from './stream.js';
import { observeClientRevocations } from './client-registry.js';

/** HTTP 状态（§4.1）：成功 200 / 领域失败 400 / 令牌不对 401 / 主机内部异常 500。 */
export const STATUS_OK = 200;
export const STATUS_BAD_REQUEST = 400;
export const STATUS_UNAUTHORIZED = 401;
export const STATUS_CONFLICT = 409;
export const STATUS_NOT_FOUND = 404;
export const STATUS_INTERNAL = 500;

/** `/mcp` 的通知（无 id）没有响应体：stdio 代理同款"静默吸收"，HTTP 用 204 收尾。 */
const STATUS_NO_CONTENT = 204;

/** JSON-RPC 2.0 协议错误码：与 stdio 代理逐字一致；工具参数错不走这里（由 `mcp-face` 出）。 */
const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

/** 令牌不对的码（`client-registry.scopeOf` 的同一个码）。 */
const UNAUTHORIZED_CODE = 'host/unauthorized';

/** 主机侧"这不是客户端的问题"的码（与 `host/actions.js` 一致）。 */
const INTERNAL = 'host/internal';

/** 请求体上限：`/rpc` 与 `/client/register` 都是小的 JSON 文档。 */
const MAX_BODY_BYTES = 1024 * 1024;

/** `/client/register` 只接受这两种 kind（§4.1 端点表；`shell` 用 root token，不注册）。 */
const REGISTRABLE_KINDS = Object.freeze(['mcp', 'cli']);

/* ─────────────────────────── 纯读取与状态映射 ─────────────────────────── */

/**
 * 一次请求自带的原始令牌，**只提取、不校验、不查表、不抛**（§4.1 v5-3）。
 *
 * `/rpc`/`/client/register` 取请求头；`/events`（浏览器不能给 WS 设自定义头）取 `?token=`。
 * 缺失、类型不对、URL 解析失败一律 `undefined`——"这块令牌行不行"不是这个函数的职责。
 *
 * @param {{ headers?: object, url?: unknown } | null | undefined} request
 * @returns {string | undefined}
 */
export function clientTokenOf(request) {
  const headers = request?.headers;
  let header;
  if (typeof headers?.get === 'function') header = headers.get(TOKEN_HEADER);
  else if (headers !== null && typeof headers === 'object') {
    header = Object.entries(headers).find(([name]) => name.toLowerCase() === TOKEN_HEADER)?.[1];
  }
  // 数组（Node 对重复头给数组）不是一块令牌：不猜、不拼。
  if (typeof header === 'string' && header !== '') return header;

  const url = request?.url;
  if (typeof url === 'string' || url instanceof URL) {
    try {
      const query = new URL(String(url), 'http://127.0.0.1').searchParams.get(TOKEN_QUERY);
      if (typeof query === 'string' && query !== '') return query;
    } catch {
      // 非法 URL 就是"没带令牌"，不是错误。
    }
  }
  return undefined;
}

/** 一个请求头，只提取不解释（重复头/非字符串一律当没给）。 */
function headerValueOf(request, name) {
  const headers = request?.headers;
  if (headers === null || typeof headers !== 'object') return undefined;
  const raw = typeof headers.get === 'function'
    ? headers.get(name)
    : Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  if (typeof raw !== 'string' || raw === '') return undefined;
  return raw;
}

/**
 * F2：`/rpc` 与 `/mcp` 共用的操作上下文。
 *
 * 取消通道就是 HTTP 本身：调用方（壳主进程/MCP 代理）在取消时 abort 自己的 fetch，连接
 * 断开后本函数把 `signal` 中止；分派器按操作类别决定中止还是安全收尾。`operationId` 与
 * `deadlineAt` 从请求头读（请求体信封保持冻结），登记与期限由分派器负责。
 *
 * 监听在请求结束时摘掉：正常回包后 `response` 的 close 会看到 `writableEnded === true`，
 * 不会误触发取消。
 */
function requestOperationOf(request, response, startedAt = Date.now()) {
  const rawId = headerValueOf(request, OPERATION_ID_HEADER);
  const operationId = rawId !== undefined && rawId.length <= OPERATION_ID_MAX_CHARS ? rawId : undefined;
  const rawDeadline = headerValueOf(request, OPERATION_DEADLINE_HEADER);
  let deadlineAt;
  if (rawDeadline !== undefined && /^\d+$/.test(rawDeadline)) {
    const parsed = Number(rawDeadline);
    if (Number.isSafeInteger(parsed)) deadlineAt = Math.min(parsed, startedAt + TIMEOUTS.RPC_DEADLINE_MAX_MS);
  }

  const controller = new AbortController();
  let disposed = false;
  const onAborted = () => {
    if (disposed) return;
    controller.abort(Object.assign(new Error('caller disconnected'), { name: 'AbortError', code: 'session/aborted' }));
  };
  const onResponseClose = () => {
    // 只有"响应还没写完就关了"才是调用方走了；正常 end() 之后 close 不算。
    if (response?.writableEnded !== true) onAborted();
  };
  try {
    request?.on?.('aborted', onAborted);
    response?.on?.('close', onResponseClose);
  } catch {
    // 假请求/假响应（测试夹具）没有事件接口时退化成"不可取消"，不影响请求本身。
  }
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      request?.removeListener?.('aborted', onAborted);
      response?.removeListener?.('close', onResponseClose);
    } catch {
      // 收尾失败不改变"已经摘掉"的事实。
    }
  };
  const invalidDeadline = deadlineAt === undefined && (rawDeadline !== undefined
    || Object.keys(request?.headers ?? {}).some(key => key.toLowerCase() === OPERATION_DEADLINE_HEADER));
  return { operationId, startedAt, deadlineAt, invalidDeadline, signal: controller.signal, dispose };
}

/**
 * 动作结果 → HTTP 状态（§4.1）。
 *
 * `host/unauthorized` 是令牌不对（401）；`host/internal` 是主机自己的缺陷（500）；其余失败都是
 * 领域失败（400）——参数错、越权、"找不到会话"这些答案是调用方该处理的。
 */
export function actionHttpStatus(result) {
  if (result?.ok === true) return STATUS_OK;
  const code = result?.error?.code;
  if (code === UNAUTHORIZED_CODE) return STATUS_UNAUTHORIZED;
  if (code === INTERNAL) return STATUS_INTERNAL;
  return STATUS_BAD_REQUEST;
}

/** 主机代码版本（`package.json`），只用于诊断，不参与判定（§3.2）。 */
export function hostVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
    return typeof manifest?.version === 'string' ? manifest.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 令牌不对的固定文案：不带任何令牌片段（§6 安全复核）。 */
const unauthorizedFailure = () => failure(UNAUTHORIZED_CODE, 'token is missing, unknown, or revoked');

/** 一条 JSON-RPC 响应：成功带 `result`，协议错误带 `error`（与 stdio 代理逐字同形）。 */
const mcpReply = (id, result) => ({ jsonrpc: '2.0', id, result });
const mcpProtocolError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** 路径部分；坏 URL 按 `/` 处理（交给下面的 404）。 */
function pathnameOf(request) {
  try {
    return new URL(request?.url ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return '/';
  }
}

/** 以小写 JSON 回一条响应；回环、一问一答，一律关连接。 */
function sendJson(response, status, body) {
  // 调用方可能在操作途中断开：那时 response 已销毁，写回包会抛 EPIPE/ERR_STREAM_WRITE_AFTER_END。
  // 结果已经记进操作登记表（可按请求号重试查询），这里只需安静地不再写。
  if (response === null || typeof response !== 'object') return false;
  if (response.writableEnded === true || response.destroyed === true) return false;
  try {
    const text = JSON.stringify(body);
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      connection: 'close',
    });
    response.end(text);
    return true;
  } catch {
    return false;
  }
}

/** 读满一个请求体；超上限按参数问题拒（由路由兜成 400）。 */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体过大'), { code: VALIDATION_FAILED_CODE }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** `/events` 握手查询串 → 订阅参数（§4.1）；非法值一律 `undefined`，由 U8 按"缺省"处理。 */
function eventsQueryOf(request) {
  try {
    const params = new URL(request?.url ?? '/', 'http://127.0.0.1').searchParams;
    const integer = (value) => (value !== null && /^\d+$/.test(value) ? Number(value) : undefined);
    const text = (value) => (value !== null && value !== '' ? value : undefined);
    return {
      since: integer(params.get('since')),
      client: text(params.get('client')),
      shellPid: integer(params.get('shellPid')),
      window: params.get('window') === 'open' ? 'open' : params.get('window') === 'hidden' ? 'hidden' : undefined,
      devSessionId: text(params.get('devSessionId')),
      channelId: text(params.get('channelId')),
    };
  } catch {
    return {};
  }
}

/** 拒绝一次 upgrade：WS 握手阶段没有 JSON body，只能写一行状态行再销毁 socket。 */
function rejectUpgrade(socket, status) {
  const reason = status === STATUS_UNAUTHORIZED
    ? 'Unauthorized'
    : status === STATUS_NOT_FOUND ? 'Not Found'
      : status === STATUS_CONFLICT ? 'Conflict' : 'Forbidden';
  try {
    socket.write?.(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } finally {
    socket.destroy?.();
  }
}

/* ─────────────────────────── 服务器 ─────────────────────────── */

/**
 * 建主机服务器。组合根（`app/main.mjs`）只负责起与关，端口由内核分配。
 *
 * @param {{
 *   dispatcher?: object | null,      动作分派器（`host/actions.js`）；缺席时 /rpc 一律 500
 *   clientRegistry?: object | null,  令牌 → 作用域的绑定表（/client/register 与鉴权都用它）
 *   service?: object | null,         会话服务（两条流的订阅方）
 *   events?: object | null,          U8 事件总线（`subscribe({since})` 给首帧 reset + 回放）
 *   WebSocketServer?: Function | null `ws` 的 WebSocketServer（默认懒加载）
 *   host?: (() => object) | object,  宿主状态读取器（`state` / `pid` / `startedAt`）
 *   version?: string,                主机代码版本（缺省读 package.json）
 *   listenHost?: string, port?: number 监听地址与端口（默认 127.0.0.1:0）
 *   now?: () => number,              启动时刻
 *   log?: (message: string) => void, 诊断出口
 * }} [options]
 */
export function createHostServer({
  uiSession = null,
  dispatcher = null,
  clientRegistry = null,
  service = null,
  events = null,
  WebSocketServer = null,
  host = () => ({}),
  version = null,
  listenHost = HOST_LISTEN_HOST,
  port = HOST_LISTEN_PORT,
  now = Date.now,
  log = (message) => console.warn(message),
  liveness = null,
  projects = null,
  occupancyContext = () => ({}),
  // item 326: optional independent logic analyzer MCP namespace (/mcp/logic).
  // Off by default; when off neither the face module nor any device transport loads.
  logicMcp = false,
  // item 321: optional independent power MCP namespace (`/mcp/power`). Off by
  // default; when off, no power schema module is loaded and the core /mcp
  // tools/list stays byte-identical to the baseline.
  powerMcp = false,
  powerProfile = null,
  // item 346 P3: static deployment policy (module pages independent of hardware).
  deploymentPolicy = null,
  mcpModules = null,
  // Environment flags resolved with the same function as the stdio proxy.
  env = null,
  // Optional Bench inventory and controlled registry writes.
  bench = null,
  // Optional HostAuditLog for authoritative Host-gate rejection auditing.
  audit = null,
} = {}) {
  const startedAt = now();
  const codeVersion = version ?? hostVersion();
  // Deployment policy is static: explicit policy wins; otherwise env + legacy module
  // flags map through the shared catalog resolver (same source as the stdio proxy).
  // Hardware online/binding never changes it.
  const resolvedDeploymentPolicy = deploymentPolicy !== null && deploymentPolicy !== undefined
    ? normalizeDeploymentPolicy(deploymentPolicy)
    : mcpModules !== null && mcpModules !== undefined
      ? normalizeDeploymentPolicy(mcpModules)
      : deploymentPolicyFromEnv(env ?? {}, {
        ...(powerMcp === true ? { powerMcp: true } : {}),
        ...(logicMcp === true ? { logicMcp: true } : {}),
      });
  // Instance-owned catalog cursor store: cursors never cross Host instances and are wiped on close().
  const catalogCursors = createCatalogCursorStore();
  const sockets = new Set();
  // 挂上来的 upgrade 路由：`/events` 是本文件的，两条流是传输层自己的。
  const upgradeRoutes = new Map();
  let streamDisposers = [];
  // 壳自报的连接（§3.2 `shell`）：attached = 至少一条 `client=shell` 的 /events 连接在。
  const shellConnections = new Set();
  let attachedShell = null;
  let hostState = 'starting';
  let stopClientRevocationObserver = null;
  let transientSeq = 0;
  let server = null;
  let listening = null;
  let wsServer = null;

  /* ── 宿主状态 ── */

  function hostSnapshot() {
    const reported = typeof host === 'function' ? host() : host;
    return {
      state: typeof reported?.state === 'string' ? reported.state : hostState,
      pid: Number.isInteger(reported?.pid) ? reported.pid : process.pid,
      startedAt: Number.isFinite(reported?.startedAt) ? reported.startedAt : startedAt,
    };
  }

  /** `shell` 三字段（§3.2）：`attached` 由连接数定，`pid`/`windowOpen` 由壳在握手时自报。 */
  function shellStatus() {
    return {
      attached: shellConnections.size > 0,
      pid: Number.isInteger(attachedShell?.pid) ? attachedShell.pid : null,
      windowOpen: attachedShell?.windowOpen === true,
    };
  }

  /**
   * 一帧对这个订阅者可见吗（§4.1 K3：作用域只由令牌给，查询串里的 key 不生效）。
   *
   * `global`（壳的 root token）全收。项目/会话级只收自己能看见的会话：带整条投影的按
   * 投影判；只带 id 的（E7/E12/E13）现查一次注册表。查不到就不发——宁可在项目级订阅者
   * 那边少一条关闭帧，也不把别的项目的 id 或活动指针透出去。
   */
  function frameVisibleTo(scope, frame) {
    if (scope === null || scope === undefined || scope.level === 'global') return true;
    const data = frame !== null && typeof frame === 'object'
      && frame.data !== null && typeof frame.data === 'object'
      ? frame.data
      : {};
    const projection = data.session !== null && typeof data.session === 'object' ? data.session : null;
    if (projection !== null) {
      return entryVisible({ projectKey: projection.project, dshSessionId: projection.dshSessionId }, scope);
    }
    // 关闭帧可能自带发布前捕获的 projectKey（如不在串口注册表里的 debug 会话）。
    if (typeof data.projectKey === 'string' && data.projectKey !== '') {
      return entryVisible({ projectKey: data.projectKey }, scope);
    }
    const id = typeof data.id === 'string' && data.id !== ''
      ? data.id
      : (typeof data.activeSessionId === 'string' && data.activeSessionId !== '' ? data.activeSessionId : null);
    // 不携带会话内容的帧（host.state / host.stopping / host.stopped / logs.pruned）照发。
    if (id === null) return true;
    if (service === null || typeof service?.getSession !== 'function') return false;
    const session = service.getSession(id, { scope: GLOBAL_SCOPE });
    if (session === null || session === undefined || typeof session?.getInfo !== 'function') return false;
    const info = session.getInfo();
    return entryVisible({ projectKey: info?.project, dshSessionId: info?.dshSessionId }, scope);
  }

  /* ── 鉴权（唯一授权点：client-registry） ── */

  /** `clientTokenOf` 之后的一步：只问注册表，不自己比字符串、不查第二次。 */
  function scopeOfToken(token) {
    try {
      return clientRegistry?.scopeOf?.(token) ?? null;
    } catch {
      return null;
    }
  }

  /** 请求入口惰性清扫空闲超租约的项目令牌；清扫失败不得影响本次请求。 */
  function sweepIdleClients() {
    try {
      clientRegistry?.sweepIdleTokens?.();
    } catch {
      // 生命周期清扫是 best-effort；授权判定仍只由 scopeOf 负责。
    }
  }

  /** 新连接闸门：停止受理后所有业务入口一律 409，避免新客户端抢入。 */
  function gateFailure() {
    return {
      status: STATUS_CONFLICT,
      body: failure('host/shutting-down', '主机正在停止，拒绝新连接'),
    };
  }

  // 从唯一授权点取可信主体标识与登记记录（不比字符串、不查第二次）。
  function authorizedIdentityOf(token) {
    try {
      const { clientId = null, record = null } = clientRegistry?.authorize?.(token) ?? {};
      return { clientId, record };
    } catch {
      return { clientId: null, record: null };
    }
  }

  /**
   * 记录客户端占用：项目级令牌（登记的 mcp/cli）算持久客户端；root token 的 shell 请求
   * 是本应用自己的面板，不算"其他客户端"；root token 自报 cli/mcp 是其他客户端，只在其
   * 请求在飞期间算占用（它没有持久连接）。
   */
  function isAppShellRequest(token, claimedKind) {
    if (scopeOfToken(token)?.level !== 'global') return false;
    return claimedKind === undefined || claimedKind === 'shell';
  }

  /**
   * 可信客户端注销回收：只清掉这批已注销 clientId 的占用条目；其余客户端（含同 pid 的
   * 其他活跃项目令牌）一律不动，存活选择与身份复核也不受影响。
   */
  if (liveness !== null && typeof clientRegistry === 'object' && clientRegistry !== null
    && typeof observeClientRevocations === 'function') {
    try {
      stopClientRevocationObserver = observeClientRevocations(clientRegistry, (clientIds) => {
        liveness.forgetClients(clientIds);
      });
    } catch {
      stopClientRevocationObserver = null;
    }
  }

  function touchClient(token, { record = undefined } = {}) {
    if (liveness === null || typeof token !== 'string' || token === '') return;
    // 只有通过注册表令牌校验的调用才允许改变占用：未知/非法 token 若先 touch 成
    // `record:null`，会被 snapshot 当成永久存活的未知客户端（作用域永远不独占）。
    const scope = scopeOfToken(token);
    if (scope === null) return;
    // root token 不产生持久占用：shell 是本应用面板，cli/mcp 是瞬时请求（走 transient 操作）。
    if (scope.level === 'global') return;
    const identity = authorizedIdentityOf(token);
    const resolved = record === undefined ? identity.record : record;
    if (resolved === null || resolved === undefined) return;
    liveness.touch(token, { clientId: identity.clientId, record: resolved });
  }

  function beginTransientOperation({ token, operationId, claimedKind }) {
    if (liveness === null || typeof operationId !== 'string' || operationId === '') return;
    if (isAppShellRequest(token, claimedKind)) return;
    liveness.operationBegin(operationId, {
      token: scopeOfToken(token)?.level === 'global' ? null : token,
      clientId: null,
      kind: claimedKind ?? 'cli',
    });
  }

  /* ── 四个路由 ── */

  function handleHealth(response) {
    const snapshot = hostSnapshot();
    sendJson(response, STATUS_OK, {
      ok: true,
      pid: snapshot.pid,
      state: snapshot.state,
      startedAt: snapshot.startedAt,
      protocol: PROTOCOL_VERSION,
      devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
      version: codeVersion,
    });
  }

  async function handleRpc(request, response) {
    const token = clientTokenOf(request);
    // F2：调用方断连 = 取消信号；请求号/期限从请求头进分派器（请求体信封不动）。
    const operation = requestOperationOf(request, response);
    try {
      let body;
      try {
        const raw = await readBody(request);
        body = raw === '' ? {} : JSON.parse(raw);
      } catch {
        // 非法 JSON 是请求形状问题；先看令牌，免得无令牌的调用方从错误里读出参数规则。
        if (token === undefined) return sendJson(response, STATUS_UNAUTHORIZED, unauthorizedFailure());
        return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, '请求体不是合法的 JSON'));
      }
      if (liveness !== null && !liveness.admitsNewConnection()) {
        return sendJson(response, STATUS_CONFLICT, failure('host/shutting-down', '主机正在停止，拒绝新请求'));
      }
      if (dispatcher === null || typeof dispatcher?.dispatch !== 'function') {
        return sendJson(response, STATUS_INTERNAL, failure(INTERNAL, '动作面尚未装配'));
      }
      const logicAction = typeof body?.action === 'string'
        && typeof dispatcher.handlesLogic === 'function'
        && dispatcher.handlesLogic(body.action) === true
        && typeof dispatcher.dispatchLogic === 'function';
      if (logicAction && resolvedDeploymentPolicy.logic !== true) {
        // Reject before touch/transient operation registration: disabled module
        // leaves no ghost liveness, lease, session, revision or device access.
        return sendJson(response, STATUS_NOT_FOUND, failure(INTERNAL, '逻辑分析仪模块未启用', {
          details: { reason: 'logic-module-disabled' },
        }));
      }
      const powerAction = typeof body?.action === 'string'
        && typeof dispatcher.handlesPower === 'function'
        && dispatcher.handlesPower(body.action) === true
        && typeof dispatcher.dispatchPower === 'function';
      // Disabled power actions must reject before any transient liveness operation
      // is registered; otherwise a root cli/mcp client leaks an unreleased op.
      if (powerAction && resolvedDeploymentPolicy.power !== true) {
        return sendJson(response, STATUS_NOT_FOUND, failure(INTERNAL, '低功耗分析仪模块未启用', {
          details: { reason: 'power-module-disabled' },
        }));
      }
      // 先确认令牌能解析出作用域，再登记占用；非法令牌交给分派器回 401，不留下占用。
      const callerScope = scopeOfToken(token);
      if (callerScope !== null) touchClient(token, { claimedKind: body?.client?.kind });
      const transientId = operation.operationId ?? `req:${++transientSeq}`;
      const tracksTransient = callerScope?.level === 'global'
        && !isAppShellRequest(token, body?.client?.kind);
      if (tracksTransient) {
        beginTransientOperation({ token, operationId: transientId, claimedKind: body?.client?.kind });
      }
      // 阶段 4：壳专用能力（能力声明 entries: ['shell']）走同一条管线，但只有
      // `dispatchShell` 认得它们；公开 41 动作与 /mcp 仍只走 `dispatch`。名字判断
      // 只是选路，不是授权：令牌/身份/能力检查仍由 dispatchShell 里的分派器执行。
      // v2.0 五工具不从公开 /rpc 动作面进入（/rpc 仍只认 41 个公开动作与壳能力）；
      // MCP 工具走 /mcp 的 tools/call，再进 dispatchDebug。见 Phase 2A §8.1。
      const shellAction = typeof body?.action === 'string'
        && typeof dispatcher.handlesShell === 'function'
        && dispatcher.handlesShell(body.action) === true
        && typeof dispatcher.dispatchShell === 'function';
      const run = shellAction
        ? dispatcher.dispatchShell
        : logicAction ? dispatcher.dispatchLogic
          : powerAction ? dispatcher.dispatchPower : dispatcher.dispatch;
      let result;
      try {
        result = await run.call(dispatcher, body, {
          token,
          operationId: operation.operationId,
          deadlineAt: operation.deadlineAt,
          signal: operation.signal,
        });
      } finally {
        if (tracksTransient) liveness?.operationEnd?.(transientId);
      }
      return sendJson(response, actionHttpStatus(result), result);
    } finally {
      operation.dispose();
    }
  }

  /* ── `/mcp`：JSON-RPC over HTTP，一问一答（§4.1、§4.7） ── */

  /**
   * 一条 JSON-RPC 消息 → 一条响应；stdio 代理会静默吸收的通知返回 null。
   *
   * 方法与工具面全部取自 `host/mcp-face.js`（与 stdio 代理同一份定义）。工具参数只由那里的
   * `toolArgumentProblem` 判一次；工具调用交给主机分派器（与 `/rpc` 同一条路），这里不另做校验。
   */
  async function answerMcpMessage(message, token, operation) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return mcpProtocolError(null, JSONRPC_INVALID_REQUEST, 'invalid request');
    }
    const isRequest = Object.hasOwn(message, 'id');
    const { id, method, params } = message;
    if (typeof method !== 'string') {
      return isRequest ? mcpProtocolError(id, JSONRPC_INVALID_REQUEST, 'invalid request: missing method') : null;
    }
    switch (method) {
      case 'initialize':
        return mcpReply(id, initializeResult(params));
      case 'ping':
        return mcpReply(id, {});
      case 'tools/list': {
        const page = toolsListPage({
          cursor: params?.cursor,
          policy: resolvedDeploymentPolicy,
          now: now(),
          cursorStore: catalogCursors,
        });
        if (!page.ok) return mcpProtocolError(id, JSONRPC_INVALID_PARAMS, page.error.message);
        return mcpReply(id, page.result);
      }
      case 'tools/call':
        return callMcpTool(id, params, token, operation);
      default:
        // 通知类方法（initialized / cancelled / progress）一律静默吸收，未知请求才报 -32601。
        return isRequest && !method.startsWith('notifications/')
          ? mcpProtocolError(id, JSONRPC_METHOD_NOT_FOUND, `unknown method ${method}`)
          : null;
    }
  }

  /** 一次工具调用：结果与错误形状由 `mcp-face` 的 `mcpResult` 统一（与 stdio 代理逐字一致）。 */
  async function callMcpTool(id, params, token, operation) {
    const args = params?.arguments ?? {};
    const name = toolNameOf(params);
    if (name === null) return mcpProtocolError(id, JSONRPC_INVALID_PARAMS, INVALID_TOOL_NAME_MESSAGE);
    const tool = TOOLS.find((entry) => entry.name === name);
    if (tool === undefined) {
      const extension = extensionToolEntry(name);
      if (extension === null) return mcpProtocolError(id, JSONRPC_INVALID_PARAMS, `unknown tool ${name}`);
      return callExtensionMcpTool(id, extension, args, token, operation);
    }
    const argFailure = toolArgumentFailure(tool, args);
    if (argFailure !== null) {
      // 工具层判的参数错不落主机：码固定 `tool/invalid-arguments`，与 stdio 代理同一条路，
      // 并保留 debug 五工具的 details / next / minimalCall。
      return mcpReply(id, mcpResult(argFailure, tool.name));
    }
    if (dispatcher === null || typeof dispatcher?.dispatch !== 'function') {
      // 主机内部缺陷也必须以错误收场，绝不回一个假的 ok。
      return mcpReply(id, mcpResult(failure(INTERNAL, '动作面尚未装配'), tool.name));
    }
    try {
      const request = { ...rpcRequest(tool.name, args), client: { kind: 'mcp' } };
      // 五个 debug 工具各自映射到独立的 debug.* 动作，走 dispatchDebug 这张登记表；
      // 仍然是同一个 runRequest（令牌/作用域/身份/操作登记），不是第二套授权。
      const run = typeof dispatcher.handlesDebug === 'function'
        && dispatcher.handlesDebug(request.action) === true
        && typeof dispatcher.dispatchDebug === 'function'
        ? dispatcher.dispatchDebug
        : dispatcher.dispatch;
      const result = await run.call(dispatcher,
        request,
        {
          token,
          operationId: operation?.operationId,
          deadlineAt: operation?.deadlineAt,
          signal: operation?.signal,
        },
      );
      return mcpReply(id, mcpResult(result, tool.name));
    } catch (error) {
      // 分派器自己抛了（连信封都没拼出来）：与 stdio 的未捕获异常同码 -32603。
      return mcpProtocolError(id, JSONRPC_INTERNAL_ERROR, operationErrorMessage(error));
    }
  }

  function benchClientOf(token) {
    const identity = authorizedIdentityOf(token);
    const record = identity.record;
    return record !== null && typeof record === 'object'
      ? {
        kind: ['mcp', 'cli', 'shell'].includes(record.kind) ? record.kind : 'mcp',
        pid: Number.isInteger(record.pid) && record.pid >= 1 ? record.pid : process.pid,
        ...(typeof record.agent === 'string' && record.agent.trim() !== '' ? { name: record.agent.trim() } : {}),
      }
      : { kind: 'mcp', pid: process.pid };
  }

  async function recordBenchScopeRejection({ tool, projectKey, client, reason, code }) {
    const safeReason = typeof reason === 'string' && /^[a-z0-9][a-z0-9-]*$/u.test(reason) ? reason : 'rejected';
    if (['bench_list', 'bench_resolve'].includes(tool) && bench !== null && typeof bench === 'object' && typeof bench[BENCH_REJECTION_AUDIT_SYMBOL] === 'function') {
      try {
        const handled = await bench[BENCH_REJECTION_AUDIT_SYMBOL]({
          projectKey,
          client,
          tool,
          reason: safeReason,
          code,
        });
        if (handled === true) return;
      } catch {
        // Best-effort audit must not break deterministic scope rejection.
      }
    }
    if (audit !== null && typeof audit?.recordBestEffort === 'function') {
      try {
        await audit.recordBestEffort({
          client,
          sessionId: tool,
          sessionType: 'bench',
          ...(typeof projectKey === 'string' && projectKey !== '' ? { project: projectKey } : {}),
          action: benchAuditAction(tool),
          outcome: 'failed',
          ...(typeof code === 'string' && code.length > 0 ? { code } : {}),
          details: { event: 'rejected', reason: safeReason },
        });
      } catch {
        // Best-effort audit must not break deterministic scope rejection.
      }
    }
  }

  /**
   * Extension-family dispatch on the unified `/mcp` face: one authoritative path for
   * bench/power/logic tools. Unknown names are -32602; a disabled module fails closed
   * with a structured error before touching any service; validation is per-family and
   * shared with the legacy module endpoints.
   */
  async function callExtensionMcpTool(id, entry, args, token, operation) {
    if (resolvedDeploymentPolicy[entry.policyKey] !== true) {
      return mcpReply(id, mcpResult(failure(BENCH_MCP_ERROR_CODES.MODULE_DISABLED,
        `MCP module ${entry.moduleId} is disabled in the deployment policy`, {
          details: { reason: 'module-disabled', module: entry.moduleId, tool: entry.name },
        }), entry.name));
    }
    if (entry.family === 'bench') {
      const resolving = entry.name === 'bench_resolve';
      if (resolving) {
        const parsed = parseBenchResolveArguments(args);
        if (!parsed.ok) return mcpReply(id, mcpResult(parsed, entry.name));
        args = parsed.value;
      } else {
        const argFailure = benchToolArgumentFailure(entry.tool, args);
        if (argFailure !== null) return mcpReply(id, mcpResult(argFailure, entry.name));
      }
      const writing = entry.name === 'bench_bind' || entry.name === 'bench_unbind';
      const identifying = entry.name === 'bench_identify';
      const method = identifying ? 'identify' : writing ? 'write' : resolving ? 'resolve' : 'list';
      const requiresProject = writing || identifying;
      if (requiresProject && typeof bench?.[method] !== 'function') {
        return mcpReply(id, mcpResult(failure(BENCH_MCP_ERROR_CODES.TOOL_NOT_IMPLEMENTED,
          `${entry.name} is not installed on this Host`, {
            details: { reason: 'tool-not-implemented', module: entry.moduleId, tool: entry.name },
          }), entry.name));
      }
      const scope = scopeOfToken(token);
      if (scope === null) return mcpProtocolError(id, JSONRPC_INVALID_PARAMS, 'unknown token scope');
      const projectKey = args.project.trim();
      const client = benchClientOf(token);
      const rejectScope = fields => {
        const pending = recordBenchScopeRejection(fields);
        if (!identifying) return pending;
        void pending.catch(() => {});
      };
      if (scope.level !== 'project' && (requiresProject || scope.level !== 'global')) {
        await rejectScope({
          tool: entry.name,
          projectKey: typeof scope.projectKey === 'string' && scope.projectKey !== '' ? scope.projectKey : projectKey,
          client,
          reason: 'scope-required',
          code: 'bench/scope-required',
        });
        return mcpReply(id, mcpResult(failure('bench/scope-required', `${entry.name} requires a project scope`, {
          details: { reason: 'scope-required' },
        }), entry.name));
      }
      if (scope.level === 'project' && scope.projectKey !== projectKey) {
        await rejectScope({
          tool: entry.name,
          projectKey: scope.projectKey,
          client,
          reason: 'scope-mismatch',
          code: 'session/scope-required',
        });
        return mcpReply(id, mcpResult(failure('session/scope-required', 'project does not match token scope', {
          details: { reason: 'scope-mismatch' },
        }), entry.name));
      }
      if (typeof bench?.[method] !== 'function') {
        return mcpReply(id, mcpResult(failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE,
          'bench discovery service is unavailable', {
            details: { reason: 'discovery-unavailable' },
          }), entry.name));
      }
      try {
        const result = await bench[method]({
          ...(identifying ? {
            startedAt: operation.startedAt,
            deadlineAt: operation.deadlineAt,
            invalidDeadline: operation.invalidDeadline,
          } : {}),
          ...(requiresProject ? {
            tool: entry.name,
            liveAuthorize: () => {
              try { return clientRegistry.authorize(token, { projectKey }); } catch { return null; }
            },
          } : {}),
          projectKey,
          args: identifying ? { ...args, project: projectKey } : args,
          scope,
          client,
          now: now(),
          signal: operation?.signal ?? null,
        });
        return mcpReply(id, mcpResult(result, entry.name));
      } catch (error) {
        if (resolving || requiresProject) {
          return mcpReply(id, mcpResult(failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE,
            'bench operation failed', { details: { reason: 'discovery-unavailable' } }), entry.name));
        }
        return mcpProtocolError(id, JSONRPC_INTERNAL_ERROR, operationErrorMessage(error));
      }
    }
    const face = entry.family === 'power' ? await loadPowerFace() : await loadLogicFace();
    const isPower = entry.family === 'power';
    const argFailure = isPower
      ? face.powerToolArgumentFailure(entry.tool, args)
      : face.logicToolArgumentFailure(entry.tool, args);
    const toResult = isPower ? face.powerMcpResult : face.logicMcpResult;
    if (argFailure !== null) return mcpReply(id, toResult(argFailure, entry.name));
    if (dispatcher === null || typeof dispatcher !== 'object' || typeof dispatcher?.dispatch !== 'function') {
      return mcpReply(id, toResult(failure(INTERNAL, '动作面尚未装配'), entry.name));
    }
    try {
      const request = {
        ...(isPower ? face.powerRpcRequest(entry.name, args) : face.logicRpcRequest(entry.name, args)),
        client: { kind: 'mcp' },
      };
      const handles = isPower ? dispatcher.handlesPower : dispatcher.handlesLogic;
      const dispatch = isPower ? dispatcher.dispatchPower : dispatcher.dispatchLogic;
      const run = typeof handles === 'function'
        && handles.call(dispatcher, request.action) === true
        && typeof dispatch === 'function'
        ? dispatch
        : dispatcher.dispatch;
      const result = await run.call(dispatcher, request, {
        token,
        operationId: operation?.operationId,
        deadlineAt: operation?.deadlineAt,
        signal: operation?.signal,
      });
      return mcpReply(id, toResult(result, entry.name));
    } catch (error) {
      return mcpProtocolError(id, JSONRPC_INTERNAL_ERROR, operationErrorMessage(error));
    }
  }

  /* ── `/mcp/logic`：可选独立 logic 工具面，停用时连模块都不加载 ── */

  let logicFacePromise = null;
  function loadLogicFace() {
    if (logicFacePromise === null) logicFacePromise = import('./logic-mcp-face.js');
    return logicFacePromise;
  }

  async function answerLogicMcpMessage(message, token, operation) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return mcpProtocolError(null, JSONRPC_INVALID_REQUEST, 'invalid request');
    }
    const isRequest = Object.hasOwn(message, 'id');
    const { id, method, params } = message;
    if (typeof method !== 'string') {
      return isRequest ? mcpProtocolError(id, JSONRPC_INVALID_REQUEST, 'invalid request: missing method') : null;
    }
    const face = await loadLogicFace();
    switch (method) {
      case 'initialize':
        return mcpReply(id, initializeResult(params));
      case 'ping':
        return mcpReply(id, {});
      case 'tools/list':
        return mcpReply(id, { tools: face.TOOLS });
      case 'tools/call': {
        const args = params?.arguments ?? {};
        const name = toolNameOf(params);
        if (name === null) return mcpProtocolError(id, JSONRPC_INVALID_PARAMS, INVALID_TOOL_NAME_MESSAGE);
        const tool = face.TOOLS.find((entry) => entry.name === name);
        if (tool === undefined) return mcpProtocolError(id, JSONRPC_INVALID_PARAMS, `unknown tool ${name}`);
        const argFailure = face.logicToolArgumentFailure(tool, args);
        if (argFailure !== null) return mcpReply(id, face.logicMcpResult(argFailure, tool.name));
        if (dispatcher === null || typeof dispatcher !== 'object') {
          return mcpReply(id, face.logicMcpResult(failure(INTERNAL, '动作面尚未装配'), tool.name));
        }
        try {
          const request = { ...face.logicRpcRequest(tool.name, args), client: { kind: 'mcp' } };
          const run = typeof dispatcher.handlesLogic === 'function'
            && dispatcher.handlesLogic(request.action) === true
            && typeof dispatcher.dispatchLogic === 'function'
            ? dispatcher.dispatchLogic
            : dispatcher.dispatch;
          const result = await run.call(dispatcher, request, {
            token,
            operationId: operation?.operationId,
            deadlineAt: operation?.deadlineAt,
            signal: operation?.signal,
          });
          return mcpReply(id, face.logicMcpResult(result, tool.name));
        } catch (error) {
          return mcpProtocolError(id, JSONRPC_INTERNAL_ERROR, operationErrorMessage(error));
        }
      }
      default:
        return isRequest && !method.startsWith('notifications/')
          ? mcpProtocolError(id, JSONRPC_METHOD_NOT_FOUND, `unknown method ${method}`)
          : null;
    }
  }

  async function handleLogicMcp(request, response) {
    const token = clientTokenOf(request);
    if (scopeOfToken(token) === null) {
      return sendJson(response, STATUS_UNAUTHORIZED, unauthorizedFailure());
    }
    if (liveness !== null && !liveness.admitsNewConnection()) {
      return sendJson(response, STATUS_CONFLICT, failure('host/shutting-down', '主机正在停止，拒绝新请求'));
    }
    touchClient(token, { claimedKind: 'mcp' });
    const operation = requestOperationOf(request, response);
    try {
      let raw;
      try {
        raw = await readBody(request);
      } catch (error) {
        return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, operationErrorMessage(error)));
      }
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        return sendJson(response, STATUS_OK, mcpProtocolError(null, JSONRPC_PARSE_ERROR, 'parse error'));
      }
      const answer = await answerLogicMcpMessage(message, token, operation);
      if (answer === null) {
        if (response.writableEnded !== true && response.destroyed !== true) {
          response.writeHead(STATUS_NO_CONTENT, { connection: 'close' });
          response.end();
        }
        return null;
      }
      return sendJson(response, STATUS_OK, answer);
    } finally {
      operation.dispose();
    }
  }

  let powerFacePromise = null;
  function loadPowerFace() {
    if (powerFacePromise === null) powerFacePromise = import('./power-mcp-face.js');
    return powerFacePromise;
  }

  async function answerPowerMcpMessage(message, token, operation) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return mcpProtocolError(null, JSONRPC_INVALID_REQUEST, 'invalid request');
    }
    const isRequest = Object.hasOwn(message, 'id');
    const { id, method, params } = message;
    if (typeof method !== 'string') {
      return isRequest ? mcpProtocolError(id, JSONRPC_INVALID_REQUEST, 'invalid request: missing method') : null;
    }
    const face = await loadPowerFace();
    const powerTools = typeof face.createPowerTools === 'function' && powerProfile !== null
      ? face.createPowerTools(powerProfile)
      : face.POWER_TOOLS;
    switch (method) {
      case 'initialize':
        return mcpReply(id, initializeResult(params));
      case 'ping':
        return mcpReply(id, {});
      case 'tools/list':
        return mcpReply(id, { tools: powerTools });
      case 'tools/call': {
        const args = params?.arguments ?? {};
        const name = toolNameOf(params);
        if (name === null) return mcpProtocolError(id, JSONRPC_INVALID_PARAMS, INVALID_TOOL_NAME_MESSAGE);
        const tool = powerTools.find((entry) => entry.name === name);
        if (tool === undefined) return mcpProtocolError(id, JSONRPC_INVALID_PARAMS, `unknown tool ${name}`);
        const argFailure = face.powerToolArgumentFailure(tool, args);
        if (argFailure !== null) return mcpReply(id, face.powerMcpResult(argFailure, tool.name));
        if (dispatcher === null || typeof dispatcher !== 'object') {
          return mcpReply(id, face.powerMcpResult(failure(INTERNAL, '动作面尚未装配'), tool.name));
        }
        try {
          const request = { ...face.powerRpcRequest(tool.name, args), client: { kind: 'mcp' } };
          const run = typeof dispatcher.handlesPower === 'function'
            && dispatcher.handlesPower(request.action) === true
            && typeof dispatcher.dispatchPower === 'function'
            ? dispatcher.dispatchPower
            : dispatcher.dispatch;
          const result = await run.call(dispatcher, request, {
            token,
            operationId: operation?.operationId,
            deadlineAt: operation?.deadlineAt,
            signal: operation?.signal,
          });
          return mcpReply(id, face.powerMcpResult(result, tool.name));
        } catch (error) {
          return mcpProtocolError(id, JSONRPC_INTERNAL_ERROR, operationErrorMessage(error));
        }
      }
      default:
        return isRequest && !method.startsWith('notifications/')
          ? mcpProtocolError(id, JSONRPC_METHOD_NOT_FOUND, `unknown method ${method}`)
          : null;
    }
  }

  async function handlePowerMcp(request, response) {
    const token = clientTokenOf(request);
    if (scopeOfToken(token) === null) {
      return sendJson(response, STATUS_UNAUTHORIZED, unauthorizedFailure());
    }
    if (liveness !== null && !liveness.admitsNewConnection()) {
      return sendJson(response, STATUS_CONFLICT, failure('host/shutting-down', '主机正在停止，拒绝新请求'));
    }
    touchClient(token, { claimedKind: 'mcp' });
    const operation = requestOperationOf(request, response);
    try {
      let raw;
      try {
        raw = await readBody(request);
      } catch (error) {
        return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, operationErrorMessage(error)));
      }
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        return sendJson(response, STATUS_OK, mcpProtocolError(null, JSONRPC_PARSE_ERROR, 'parse error'));
      }
      const answer = await answerPowerMcpMessage(message, token, operation);
      if (answer === null) {
        if (response.writableEnded !== true && response.destroyed !== true) {
          response.writeHead(STATUS_NO_CONTENT, { connection: 'close' });
          response.end();
        }
        return null;
      }
      return sendJson(response, STATUS_OK, answer);
    } finally {
      operation.dispose();
    }
  }

  /**
   * `/mcp`：令牌只从 `clientTokenOf` 提取，校验交给唯一授权点 `scopeOf`（缺失/不符 → 401）。
   * 请求体就是分帧：一条消息进、一条响应出；通知没有响应体，回 204。
   */
  async function handleMcp(request, response) {
    const receivedAt = now();
    const token = clientTokenOf(request);
    if (scopeOfToken(token) === null) {
      return sendJson(response, STATUS_UNAUTHORIZED, unauthorizedFailure());
    }
    if (liveness !== null && !liveness.admitsNewConnection()) {
      return sendJson(response, STATUS_CONFLICT, failure('host/shutting-down', '主机正在停止，拒绝新请求'));
    }
    touchClient(token, { claimedKind: 'mcp' });
    // F2：MCP 工具调用也走同一条操作上下文（断连=取消；期限/请求号从同一组头读）。
    const operation = requestOperationOf(request, response, receivedAt);
    try {
      let raw;
      try {
        raw = await readBody(request);
      } catch (error) {
        return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, operationErrorMessage(error)));
      }

      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        // 与 stdio 相同：解析失败是 JSON-RPC 的 -32700，不是 HTTP 的领域失败。
        return sendJson(response, STATUS_OK, mcpProtocolError(null, JSONRPC_PARSE_ERROR, 'parse error'));
      }

      const answer = await answerMcpMessage(message, token, operation);
      if (answer === null) {
        if (response.writableEnded !== true && response.destroyed !== true) {
          response.writeHead(STATUS_NO_CONTENT, { connection: 'close' });
          response.end();
        }
        return null;
      }
      return sendJson(response, STATUS_OK, answer);
    } finally {
      operation.dispose();
    }
  }

  async function handleRegister(request, response) {
    const token = clientTokenOf(request);
    // 注册只验 root token（§4.1 K3 第 5 条）：用唯一授权点判，不自己比字符串。
    const scope = scopeOfToken(token);
    if (scope === null || scope.level !== 'global') {
      return sendJson(response, STATUS_UNAUTHORIZED, unauthorizedFailure());
    }

    let body;
    try {
      body = JSON.parse(await readBody(request));
    } catch {
      return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, '请求体不是合法的 JSON'));
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, '注册请求体必须是一个对象'));
    }
    if (!REGISTRABLE_KINDS.includes(body.kind)) {
      return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, `kind 必须是 ${REGISTRABLE_KINDS.join(' 或 ')}`));
    }
    if (body.agent !== undefined && body.agent !== null && typeof body.agent !== 'string') {
      return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, 'agent 必须是字符串'));
    }
    if (body.pid !== undefined && body.pid !== null && !Number.isInteger(body.pid)) {
      return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, 'pid 必须是整数'));
    }
    // U7 裁定 A：端点层的 `project?` 别名成 `projectKey`（`register()` 入参保持 projectKey）。
    // `kind:'mcp'` 必须显式给合法项目键（v3 §5.4.3）：缺省/空白/保留名/`uncategorized` 都不接受。
    // `kind:'cli'` 保留 `resolveProjectKey` 的 `uncategorized` 兼容默认。
    let requestedProject = body.projectKey ?? body.project;
    // owner 2026-12-22：注册时若 project 传入已注册项目的源文件夹路径，先解析为项目键再校验/绑定；
    // 注册仍只认 root token（上面已验），解析失败/未命中保持原值走原校验，不放宽鉴权。
    if (typeof requestedProject === 'string' && projects !== null
      && typeof projects.resolveProjectInput === 'function') {
      try {
        const resolved = await projects.resolveProjectInput(requestedProject);
        if (typeof resolved === 'string') requestedProject = resolved;
      } catch {
        // 保持原值：让既有的参数校验/注册流程按原样处理。
      }
    }
    let projectKey;
    if (body.kind === 'mcp') {
      const problem = mcpProjectKeyProblem(requestedProject);
      if (problem !== null) {
        return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, problem));
      }
      projectKey = requestedProject.trim();
    } else {
      try {
        projectKey = resolveProjectKey(requestedProject);
      } catch (error) {
        return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, operationErrorMessage(error)));
      }
    }
    try {
      if (liveness !== null && !liveness.admitsNewConnection()) {
        return sendJson(response, STATUS_CONFLICT, failure('host/shutting-down', '主机正在停止，拒绝新注册'));
      }
      const registered = clientRegistry.register({
        kind: body.kind,
        projectKey,
        agent: body.agent ?? null,
        pid: body.pid ?? null,
      });
      touchClient(registered.token, { record: registered.record });
      // 响应只有这三件：令牌绝不回显在错误里，也不带进别的字段。
      return sendJson(response, STATUS_OK, {
        clientId: registered.clientId,
        token: registered.token,
        scope: { level: 'project', projectKey },
      });
    } catch (error) {
      return sendJson(response, STATUS_INTERNAL, failure(INTERNAL, operationErrorMessage(error)));
    }
  }

  /**
   * `/client/revoke`：项目级令牌持有者自行注销自己的令牌（ADV-003：正常退出 / 本地 LRU 淘汰
   * 走同一条可信注册生命周期）。只认请求头里的那把令牌本身；root token 不在此注销，返回 400。
   */
  async function handleRevoke(request, response) {
    const token = clientTokenOf(request);
    const scope = scopeOfToken(token);
    if (scope === null) {
      return sendJson(response, STATUS_UNAUTHORIZED, unauthorizedFailure());
    }
    if (scope.level !== 'project') {
      return sendJson(response, STATUS_BAD_REQUEST, failure(VALIDATION_FAILED_CODE, '只有项目级令牌可以自行注销'));
    }
    if (liveness !== null && !liveness.admitsNewConnection()) {
      return sendJson(response, STATUS_CONFLICT, failure('host/shutting-down', '主机正在停止，拒绝新请求'));
    }
    let revoked = false;
    try {
      revoked = clientRegistry?.revoke?.(token) === true;
    } catch {
      revoked = false;
    }
    return sendJson(response, STATUS_OK, { ok: true, value: { revoked } });
  }

  /** `/events`：WS upgrade，`?token=` 鉴权；首帧 reset 与回放由 U8 的 `subscribe()` 保证。 */
  async function handleEventsUpgrade(request, socket, head) {
    const token = clientTokenOf(request);
    const scope = scopeOfToken(token);
    if (scope === null) return rejectUpgrade(socket, STATUS_UNAUTHORIZED);
    if (liveness !== null && !liveness.admitsNewConnection()) {
      return rejectUpgrade(socket, STATUS_CONFLICT);
    }
    if (events === null || typeof events?.subscribe !== 'function') return rejectUpgrade(socket, STATUS_INTERNAL);
    const query = eventsQueryOf(request);
    touchClient(token);
    wsServer ??= new (await loadWebSocketServer(WebSocketServer))({ noServer: true });
    wsServer.handleUpgrade(request, socket, head, (ws) => {
      // 壳自报 `client=shell&shellPid=<pid>&window=open|hidden`：主机只记录、不遥控窗口。
      const isShell = query.client === 'shell';
      if (isShell) {
        shellConnections.add(ws);
        if (Number.isInteger(query.shellPid) || query.window !== undefined) {
          attachedShell = { pid: query.shellPid ?? null, windowOpen: query.window === 'open' };
        }
      }
      const cleanup = () => {
        if (!isShell) return;
        shellConnections.delete(ws);
        if (shellConnections.size === 0) attachedShell = null;
      };
      ws.on?.('close', cleanup);
      ws.on?.('error', cleanup);
      // 实时帧与首帧之间有一步空档：先挂实时订阅（帧先进缓冲），再取快照，reset 发出后
      // 把缓冲里比快照新的帧按序补上——树靠实时帧更新，漏一帧就要等下一次重连才补回来。
      /** @type {object[]} */
      const pendingFrames = [];
      let streaming = false;
      let stopFrames = null;
      const channelFilter = (query.devSessionId !== undefined || query.channelId !== undefined)
        ? {
          devSessionId: query.devSessionId ?? null,
          channelId: query.channelId ?? null,
        }
        : null;
      const channelOfFrame = (frame) => {
        const data = frame !== null && typeof frame === 'object' && frame.data !== null && typeof frame.data === 'object'
          ? frame.data
          : {};
        const projection = data.session !== null && typeof data.session === 'object' ? data.session : null;
        if (projection !== null) {
          return {
            devSessionId: typeof projection.devSessionId === 'string' ? projection.devSessionId : projection.id,
            channelId: typeof projection.channelId === 'string' ? projection.channelId : null,
          };
        }
        const id = typeof data.id === 'string' && data.id !== '' ? data.id : null;
        const explicitDevSessionId = typeof data.devSessionId === 'string' && data.devSessionId !== ''
          ? data.devSessionId
          : (typeof frame.devSessionId === 'string' && frame.devSessionId !== '' ? frame.devSessionId : null);
        const explicitChannelId = typeof data.channelId === 'string' && data.channelId !== ''
          ? data.channelId
          : (typeof frame.channelId === 'string' && frame.channelId !== '' ? frame.channelId : null);
        if (id === null && explicitDevSessionId === null && explicitChannelId === null) {
          return { devSessionId: null, channelId: null };
        }
        if (explicitChannelId !== null) {
          return { devSessionId: explicitDevSessionId ?? id, channelId: explicitChannelId };
        }
        if (id === null) return { devSessionId: explicitDevSessionId, channelId: null };
        let channelId = null;
        if (typeof service?.channelDescriptor === 'function') {
          try {
            channelId = service.channelDescriptor({ devSessionId: id, scope: GLOBAL_SCOPE })?.channelId ?? null;
          } catch {
            channelId = null;
          }
        }
        return { devSessionId: id, channelId };
      };
      const filterFrame = (frame) => {
        if (channelFilter === null || frame === null || typeof frame !== 'object') return frame;
        if (frame.type === 'sessions.reset') {
          const data = frame.data !== null && typeof frame.data === 'object' ? frame.data : {};
          const sessions = Array.isArray(data.sessions) ? data.sessions : [];
          const filtered = sessions.filter((item) => {
            if (item === null || typeof item !== 'object') return false;
            const devSessionId = typeof item.devSessionId === 'string' ? item.devSessionId : item.id;
            if (channelFilter.devSessionId !== null && devSessionId !== channelFilter.devSessionId) return false;
            if (channelFilter.channelId !== null && item.channelId !== channelFilter.channelId) return false;
            return true;
          });
          const debugRows = Array.isArray(data.debugSessions) ? data.debugSessions : null;
          const filteredDebug = debugRows === null ? null : debugRows.filter((item) => {
            if (item === null || typeof item !== 'object') return false;
            const devSessionId = typeof item.devSessionId === 'string' ? item.devSessionId : item.sessionId;
            if (channelFilter.devSessionId !== null && devSessionId !== channelFilter.devSessionId) return false;
            if (channelFilter.channelId !== null && item.channelId !== channelFilter.channelId) return false;
            return true;
          });
          return {
            ...frame,
            data: {
              ...data,
              sessions: filtered,
              ...filteredDebug === null ? {} : { debugSessions: filteredDebug },
            },
          };
        }
        const identity = channelOfFrame(frame);
        if (channelFilter.devSessionId !== null && identity.devSessionId !== channelFilter.devSessionId) return null;
        if (channelFilter.channelId !== null) {
          // 无法证明 Channel 身份匹配就拒绝（尤其 session.closed 发布前已从注册表移除，
          // 旧逻辑对未知 channelId 放行会让只带 channelId 的订阅收到异 Channel 的关闭帧）。
          if (identity.channelId === null || identity.channelId !== channelFilter.channelId) return null;
        }
        return frame;
      };
      const sendFrame = (frame) => {
        const filtered = filterFrame(frame);
        if (filtered === null) return true;
        try {
          ws.send(JSON.stringify(filtered));
          return true;
        } catch {
          // 对端已经走了：close/error 会收尾。
          return false;
        }
      };
      const pushFrame = (frame) => {
        if (!frameVisibleTo(scope, frame)) return;
        if (!streaming) {
          pendingFrames.push(frame);
          return;
        }
        if (!sendFrame(frame)) stopFrames?.();
      };
      if (typeof events.onFrame === 'function') stopFrames = events.onFrame(pushFrame);
      ws.on?.('close', () => stopFrames?.());
      ws.on?.('error', () => stopFrames?.());
      // 订阅参数原样透传；首帧 `sessions.reset`、回放窗口、256 KiB 截断都是 U8 的事。
      const backlog = events.subscribe({ since: query.since, scope });
      for (const frame of backlog) {
        // reset 已按订阅 scope 生成；回放帧与 live 帧走同一套作用域过滤，
        // 不能因 since 重连把别的项目的会话事件补发出去。
        if (frame?.type !== 'sessions.reset' && !frameVisibleTo(scope, frame)) continue;
        if (!sendFrame(frame)) break;
      }
      streaming = true;
      const lastSeq = backlog.length > 0 && Number.isInteger(backlog[backlog.length - 1]?.seq)
        ? backlog[backlog.length - 1].seq
        : -1;
      for (const frame of pendingFrames) {
        if (Number.isInteger(frame?.seq) && frame.seq <= lastSeq) continue;
        if (!sendFrame(frame)) break;
      }
      pendingFrames.length = 0;
    });
  }

  /* ── upgrade 分发 ── */

  /** 传输层要的 `webServer.registerUpgrade` 形状（`host/stream.js` 的契约）。 */
  const webServerAdapter = {
    registerUpgrade: ({ path: routePath, handler }) => {
      upgradeRoutes.set(routePath, handler);
      return () => {
        if (upgradeRoutes.get(routePath) === handler) upgradeRoutes.delete(routePath);
      };
    },
  };

  /**
   * 把统一的 Channel 流（串口 + SSH 终端）挂到本服务器上：只把"鉴权"接到同一把令牌上
   * （`clientTokenOf` → `scopeOf`）。流也是读，作用域由令牌给，查询串里的 key 不生效。
   */
  function mountStreams(WebSocketServerClass) {
    if (service === null || typeof service !== 'object') return [];
    if (typeof service.subscribe !== 'function'
      && typeof service.subscribeTerminal !== 'function'
      && typeof service.subscribeChannel !== 'function') return [];
    const connection = {
      async admitConnection(request) {
        const token = clientTokenOf(request);
        const scope = scopeOfToken(token);
        if (scope === null) return { rejection: STATUS_UNAUTHORIZED };
        if (liveness !== null && !liveness.admitsNewConnection()) return { rejection: STATUS_CONFLICT };
        return { peer: null, release: () => {} };
      },
    };
    return [registerChannelStream({
      webServer: webServerAdapter,
      connection,
      service,
      WebSocketServer: WebSocketServerClass,
      resolveCallerScope: () => undefined,
      // 作用域只由令牌给：root 令牌 = global，项目令牌 = 绑定项目；查询串的 key 不生效。
      scopeOfRequest: (request) => scopeOfToken(clientTokenOf(request)),
    })];
  }

  async function onUpgrade(request, socket, head) {
    const route = upgradeRoutes.get(pathnameOf(request));
    if (route === undefined) return rejectUpgrade(socket, STATUS_NOT_FOUND);
    try {
      await route(request, socket, head);
    } catch (error) {
      log(`[host] upgrade 处理失败：${operationErrorMessage(error)}`);
      rejectUpgrade(socket, STATUS_INTERNAL);
    }
  }

  /* ── 路由 ── */

  async function route(request, response) {
    sweepIdleClients();
    const pathname = pathnameOf(request);
    if (uiSession && request.method === 'POST' && (pathname === '/ui/session' || pathname === '/ui/stop')) {
      const token = request.headers['x-skylight-token'];
      let body;
      try { body = JSON.parse(await readBody(request)); }
      catch { return sendJson(response, STATUS_BAD_REQUEST, unauthorizedFailure()); }
      const result = pathname === '/ui/stop'
        ? await uiSession.stop(token)
        : await uiSession.dispatch(token, body);
      if (pathname === '/ui/stop' && !result.ok && result.value?.accepted) {
        return sendJson(response, result.value.captureState === 'stopping' ? 202 : 409, result);
      }
      return sendJson(response, result.ok ? STATUS_OK : STATUS_UNAUTHORIZED, result);
    }
    if (request.method === 'GET' && pathname === ENDPOINTS.HEALTH) return handleHealth(response);
    if (request.method === 'POST' && pathname === ENDPOINTS.RPC) return handleRpc(request, response);
    if (request.method === 'POST' && pathname === ENDPOINTS.MCP) return handleMcp(request, response);
    if (request.method === 'POST' && pathname === '/mcp/logic') {
      response.setHeader?.('x-skylight-mcp-compat-version', String(LEGACY_MCP_COMPATIBILITY_VERSION));
      if (resolvedDeploymentPolicy.logic !== true) {
        return sendJson(response, STATUS_NOT_FOUND, failure(INTERNAL, `没有这个路由：${request.method} ${pathname}`));
      }
      return handleLogicMcp(request, response);
    }
    if (request.method === 'POST' && pathname === '/mcp/power') {
      response.setHeader?.('x-skylight-mcp-compat-version', String(LEGACY_MCP_COMPATIBILITY_VERSION));
      if (resolvedDeploymentPolicy.power !== true) {
        return sendJson(response, STATUS_NOT_FOUND, failure(INTERNAL, `没有这个路由：${request.method} ${pathname}`));
      }
      return handlePowerMcp(request, response);
    }
    if (request.method === 'POST' && pathname === ENDPOINTS.CLIENT_REGISTER) return handleRegister(request, response);
    if (request.method === 'POST' && pathname === ENDPOINTS.CLIENT_REVOKE) return handleRevoke(request, response);
    // `/events` 与两条流是 upgrade，不走这里。
    return sendJson(response, STATUS_NOT_FOUND, failure(INTERNAL, `没有这个路由：${request.method} ${pathname}`));
  }

  /* ── 起 / 关 ── */

  /** 起监听：`127.0.0.1:0`，返回内核分配的端口（只进发现文件，§4.1）。幂等。 */
  async function listen() {
    if (server !== null) return listening;
    const WebSocketServerClass = await loadWebSocketServer(WebSocketServer);
    streamDisposers = mountStreams(WebSocketServerClass);
    upgradeRoutes.set(ENDPOINTS.EVENTS, handleEventsUpgrade);

    const created = http.createServer((request, response) => {
      route(request, response).catch((error) => {
        try {
          sendJson(response, STATUS_INTERNAL, failure(INTERNAL, operationErrorMessage(error)));
        } catch {
          // 对端已经走了。
        }
      });
    });
    server = created;
    created.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    created.on('upgrade', (request, socket, head) => { void onUpgrade(request, socket, head); });
    created.on('clientError', (_error, socket) => socket.destroy?.());

    await new Promise((resolve, reject) => {
      created.once('error', reject);
      created.listen(port, listenHost, resolve);
    });
    listening = created.address().port;
    // Host startup observation: start injected read-only discovery/rescan once listening.
    try { Promise.resolve(bench?.start?.()).catch(() => {}); } catch { /* best-effort observation start */ }
    // 监听器不拖住进程：进程什么时候退由 S4 决定，不是"还有一条连接"。
    created.unref?.();
    return listening;
  }

  /** 关服务器：先撤传输路由，再断连接，最后 close。幂等。 */
  async function close() {
    catalogCursors.clear();
    try { await bench?.stop?.(); } catch { /* best-effort observation stop */ }
    if (stopClientRevocationObserver !== null) {
      stopClientRevocationObserver();
      stopClientRevocationObserver = null;
    }
    for (const dispose of streamDisposers) {
      try {
        dispose();
      } catch {
        // 关不掉的传输层不许挡住关主机。
      }
    }
    streamDisposers = [];
    upgradeRoutes.clear();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    shellConnections.clear();
    attachedShell = null;
    if (server === null) return;
    const closing = server;
    server = null;
    await new Promise((resolve) => {
      closing.close?.(() => resolve());
      // 已经 destroy 的 socket 不会再回调；兜一层，别把关闭流程挂住。
      setTimeout(resolve, 1000).unref?.();
    });
    listening = null;
  }

  return {
    get port() { return listening; },
    get url() { return listening === null ? null : `http://${listenHost}:${listening}`; },
    listen,
    close,
    /**
     * 补上分派器（组合根先起服务器、后建分派器时用）。
     *
     * `/rpc` 在**第一次请求之前**装好即可：服务器在 `listen()` 之后才受理，这里早于它。
     */
    attach({ dispatcher: wired } = {}) {
      if (wired !== null && wired !== undefined) dispatcher = wired;
    },
    /** 新连接闸门与占用快照（组合根注入）。 */
    liveness,
    /** 宿主状态机（U5 写）：`starting` / `running` / `stopping` / `stopped`。 */
    setState(state) { hostState = state; },
    shellStatus,
    /** 给分派器用的宿主绑定（`host.status` 的 `shell` 与宿主三字段）。 */
    bindings: {
      shellStatus,
      hostStatus: () => ({
        ...hostSnapshot(),
        shell: shellStatus(),
        liveness: liveness?.snapshot({
          shellAttached: shellConnections.size > 0,
          ...(occupancyContext() ?? {}),
        }) ?? null,
      }),
    },
    /** 供测试与诊断观察：当前挂载的 upgrade 路由。 */
    upgradePaths: () => [...upgradeRoutes.keys()],
  };

  /** `ws` 只在真起服务器时才加载：单测分派器不需要它。 */
  async function loadWebSocketServer(explicit) {
    if (typeof explicit === 'function') return explicit;
    const module = await import('ws');
    return module.WebSocketServer ?? module.default?.WebSocketServer;
  }
}
