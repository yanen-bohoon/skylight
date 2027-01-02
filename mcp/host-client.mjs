/**
 * 主机 HTTP 客户端（U22）：注册一次换出**项目级令牌**，之后每个 `/rpc` 都带它（§4.1 K3、§6）。
 *
 * 代理只在这一层碰 HTTP：URL、令牌头、信封判定与错误换面都在这里，`proxy.mjs` 不再自己拼
 * 第二份请求头或第二套码表。职责照 v0 的 `mcp-server:scripts/mcp-host-adapter.mjs`，判据按
 * §4.7 换掉：v0 的 `knownCode()` 拿全前缀表判"这像不像主机码"，v1 只保留两支——`HOST_CODES`
 * （MCP 面自己的稳定码）与本层自己的 `cli/` 族；主机回的码一律原样透传（代理不再另判前缀），
 * `cli/*` 既不进主机、也不进 MCP 面。
 */
import {
  ENDPOINTS,
  OPERATION_DEADLINE_HEADER,
  OPERATION_ID_HEADER,
  TIMEOUTS,
  TOKEN_HEADER,
  operationDeadlineMs,
} from '../host/protocol.js';
import {
  cancelledResult,
  deadlineExceededResult,
  errorMessage,
  failure,
  serviceErrorCode,
} from '../host/operation-result.js';

/** MCP 面自己的两个稳定码（§4.7 错误映射表）：只在本层"自己造码"时用得上。 */
export const HOST_CODES = Object.freeze(['host-not-running', 'host-launch-failed']);

/** 本层自己的码族。v1 里只可能来自传输失败（`cli/*` 不进主机、也不进 MCP 面）。 */
const LOCAL_CODE_PREFIXES = Object.freeze(['cli/']);

/**
 * 令牌不对的 HTTP 状态（§4.1）。不 import `host/host-server.js` 的常量：G2 只许代理读三张表。
 */
const STATUS_UNAUTHORIZED = 401;

/** 自行注销的等待上限：正常退出与 LRU 淘汰都只是 best-effort 回收，不能拖住调用方/退出。 */
const REVOKE_DEADLINE_MS = 1500;

/**
 * 一块"已知码"：只认 `HOST_CODES` 与 `cli/` 两支，其余一律不知道（返回 null）。
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function knownCode(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  if (HOST_CODES.includes(raw)) return raw;
  return serviceErrorCode({ code: raw }, null, LOCAL_CODE_PREFIXES);
}

/** 连不上：原始错误自带的码不在那两支里就落到 `host-not-running`（§4.7 第一行）。 */
function unreachable(code, message) {
  return failure(knownCode(code) ?? 'host-not-running', message);
}

/** 主机信封的 `error` 原样搬（码不换，§4.7）；缺字段才补兜底。 */
function errorOf(payload, fallbackMessage) {
  const source = payload?.error !== null && typeof payload?.error === 'object' ? payload.error : {};
  return {
    code: typeof source.code === 'string' && source.code !== '' ? source.code : 'host/internal',
    message: typeof source.message === 'string' && source.message !== '' ? source.message : fallbackMessage,
    ...source.details !== null && typeof source.details === 'object' ? { details: source.details } : {},
  };
}

/**
 * 一次 POST。四种结果：`response`（拿到了 JSON 对象）、`unreachable`（连不上或答非所问）、
 * `cancelled`（调用方 signal 中止）、`deadline`（本层等待期限到点）。
 *
 * F2：每次请求都自带一个明确期限（`AbortSignal.timeout`），并可选叠加调用方 signal；
 * 后者用于 MCP `notifications/cancelled` 一路传到 HTTP。操作号/期限随请求头走，信封不动。
 *
 * @returns {Promise<
 *   { kind: 'response', status: number, payload: object }
 *   | { kind: 'unreachable', message: string, code?: string }
 *   | { kind: 'cancelled', message: string }
 *   | { kind: 'deadline', message: string }
 * >}
 */
async function postJson(fetchImpl, url, pathname, {
  token,
  body,
  signal = null,
  operationId = undefined,
  deadlineAt = undefined,
  deadlineMs = TIMEOUTS.RPC_DEADLINE_MS,
} = {}) {
  const headers = { 'content-type': 'application/json', [TOKEN_HEADER]: token };
  if (typeof operationId === 'string' && operationId !== '') headers[OPERATION_ID_HEADER] = operationId;
  if (Number.isFinite(deadlineAt)) headers[OPERATION_DEADLINE_HEADER] = String(Math.floor(deadlineAt));

  const waitMs = Number.isFinite(deadlineAt)
    ? Math.max(1, Math.min(deadlineMs, deadlineAt - Date.now()))
    : deadlineMs;
  const timeoutSignal = AbortSignal.timeout(waitMs);
  const callerSignal = signal !== null && signal !== undefined && typeof signal.addEventListener === 'function'
    ? signal
    : null;
  const combined = callerSignal !== null
    ? AbortSignal.any([callerSignal, timeoutSignal])
    : timeoutSignal;

  let response;
  try {
    response = await fetchImpl(`${url}${pathname}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    if (callerSignal?.aborted === true) return { kind: 'cancelled', message: 'the MCP call was cancelled' };
    if (timeoutSignal.aborted === true) {
      return { kind: 'deadline', message: `the MCP call exceeded its ${waitMs}ms deadline` };
    }
    const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined;
    return { kind: 'unreachable', message: errorMessage(error), ...code === undefined ? {} : { code } };
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    return { kind: 'response', status: response.status, payload };
  }
  // 401 也可能没有信封（中间层/别的实现）：那也是令牌不对，不是"连不上主机"。
  if (response.status === STATUS_UNAUTHORIZED) {
    return { kind: 'response', status: response.status, payload: failure('host/unauthorized', 'token is missing, unknown, or revoked') };
  }
  return { kind: 'unreachable', message: `HTTP ${response.status} 回了非契约信封` };
}

/**
 * @param {{ fetchImpl?: Function, warn?: (message: string) => void, deadlineMs?: number }} [options]
 */
export function createHostClient({
  fetchImpl = fetch,
  warn = () => {},
  deadlineMs = operationDeadlineMs(),
} = {}) {
  return Object.freeze({
    /**
     * `POST /client/register`：root token → 项目级令牌（§4.1 端点表、K3 第 5 条）。
     *
     * 项目键在注册时定死；要换项目只能重新注册，而重新注册又需要 root token（= 壳/人的能力）。
     *
     * @param {{ url: string, rootToken: string, project: string, agent?: string | null, pid?: number }} input
     */
    async register({ url, rootToken, project, agent = null, pid = process.pid }) {
      const answer = await postJson(fetchImpl, url, ENDPOINTS.CLIENT_REGISTER, {
        token: rootToken,
        body: { kind: 'mcp', project, ...agent === null ? {} : { agent }, pid },
        deadlineMs,
        deadlineAt: Date.now() + deadlineMs,
      });
      if (answer.kind === 'deadline') {
        warn(`[mcp] /client/register 期限到点：${answer.message}`);
        return deadlineExceededResult();
      }
      if (answer.kind === 'cancelled') return cancelledResult({ reason: 'caller' });
      if (answer.kind === 'unreachable') {
        warn(`[mcp] /client/register 连不上：${answer.message}`);
        return unreachable(answer.code, answer.message);
      }
      // 成功的回包是 `{clientId, token, scope}`（§4.1 端点表）；只有失败才走 `{ok:false,error}` 信封。
      if (answer.payload.ok === false) return { ok: false, error: errorOf(answer.payload, '注册项目级令牌失败') };
      if (typeof answer.payload.token !== 'string' || answer.payload.token === '') {
        return failure('host/internal', '/client/register 的回包里没有令牌');
      }
      return { ok: true, token: answer.payload.token, scope: answer.payload.scope ?? null };
    },

    /**
     * `POST /client/revoke`：项目级令牌持有者自行注销该令牌（ADV-003：正常退出 / 本地 LRU 淘汰）。
     *
     * 只注销请求头里那把令牌本身，不需要 root token；令牌已失效（401）也视为已释放，幂等。
     * 任何失败都不抛——回收是 best-effort，不能反过来打断工具调用或进程退出。
     *
     * @param {{ url: string, token: string, deadlineMs?: number }} input
     * @returns {Promise<{ ok: boolean, revoked?: boolean, alreadyGone?: boolean }>}
     */
    async revoke({ url, token, deadlineMs: revokeDeadlineMs = REVOKE_DEADLINE_MS }) {
      if (typeof token !== 'string' || token === '') return { ok: false };
      const answer = await postJson(fetchImpl, url, ENDPOINTS.CLIENT_REVOKE, {
        token,
        body: {},
        deadlineMs: revokeDeadlineMs,
      });
      if (answer.kind !== 'response') return { ok: false };
      if (answer.status === STATUS_UNAUTHORIZED || answer.payload?.error?.code === 'host/unauthorized') {
        return { ok: true, alreadyGone: true };
      }
      if (answer.payload?.ok === true && answer.payload.value?.revoked === true) {
        return { ok: true, revoked: true };
      }
      // HTTP 200 + ok:true 但缺 value / value.revoked 不为 true 都不能证明主机确认释放，按未确认失败处理。
      return { ok: false };
    },

    /**
     * `POST /rpc`：一次动作，带**项目级令牌**（不是发现文件里的 root token）。
     *
     * 只有"连不上/回的不是契约信封"算连接失败；主机回了 `{ok:false,error}` 就是领域结果，原样
     * 交给 MCP 面映射——`host/unauthorized` 由代理据此重读发现文件（§4.7 该行）。
     *
     * F2：`options.signal` 来自 stdio 的 `notifications/cancelled`；`operationId/deadlineAt`
     * 可选地由调用方给（重试同号请求时才会用到）。期限缺省为 `deadlineMs`。
     *
     * @param {{ url: string, token: string }} target
     * @param {string} action
     * @param {object} params
     * @param {{ signal?: AbortSignal | null, operationId?: string, deadlineAt?: number }} [options]
     */
    async mcp({ url, token }, toolName, args, options = {}) {
      const deadlineAt = Number.isFinite(options?.deadlineAt) ? options.deadlineAt : Date.now() + deadlineMs;
      const answer = await postJson(fetchImpl, url, ENDPOINTS.MCP, {
        token,
        body: {
          jsonrpc: '2.0',
          id: `proxy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        },
        signal: options?.signal ?? null,
        operationId: options?.operationId,
        deadlineAt,
        deadlineMs,
      });
      if (answer.kind === 'cancelled') return { kind: 'cancelled' };
      if (answer.kind === 'deadline') return { kind: 'deadline' };
      if (answer.kind === 'unreachable') {
        warn(`[mcp] /mcp 连不上：${answer.message}`);
        return { kind: 'unreachable' };
      }
      const payload = answer.payload;
      if (payload?.error !== undefined) {
        const result = { ok: false, error: errorOf(payload, 'MCP tools/call 失败') };
        // Preserve the numeric JSON-RPC error code non-enumerably so the proxy can
        // distinguish an old Host rejecting extension tools (-32602) without changing
        // the serialized error envelope of existing tools.
        if (typeof payload.error?.code === 'number') {
          Object.defineProperty(result, 'jsonRpcErrorCode', {
            value: payload.error.code,
            enumerable: false,
            writable: false,
            configurable: true,
          });
        }
        return { kind: 'response', result };
      }
      const content = payload?.result?.content;
      const text = Array.isArray(content) && content[0] !== null && typeof content[0] === 'object' ? content[0].text : null;
      if (typeof text !== 'string') {
        return { kind: 'response', result: failure('host/internal', '/mcp 的 tools/call 没有内容') };
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { kind: 'response', result: failure('host/internal', '/mcp 的 tools/call 内容不是 JSON') };
      }
      if (parsed !== null && typeof parsed === 'object' && parsed.ok === true) {
        const { ok, ...value } = parsed;
        return { kind: 'response', result: { ok: true, value } };
      }
      if (parsed !== null && typeof parsed === 'object' && parsed.ok === false) {
        return { kind: 'response', result: parsed };
      }
      return { kind: 'response', result: { ok: true, value: parsed } };
    },

    async rpc({ url, token }, action, params, options = {}) {
      const effectiveDeadlineMs = Number.isFinite(options?.deadlineMs)
        ? options.deadlineMs
        : (action === 'serial.flash' ? operationDeadlineMs(params) : deadlineMs);
      const deadlineAt = Number.isFinite(options?.deadlineAt) ? options.deadlineAt : Date.now() + effectiveDeadlineMs;
      const answer = await postJson(fetchImpl, url, ENDPOINTS.RPC, {
        token,
        // §4.1 信封；`kind:'mcp'` 只用于分类，权限仍由令牌决定（K3）。
        body: { action, params, client: { kind: 'mcp', pid: process.pid } },
        signal: options?.signal ?? null,
        operationId: options?.operationId,
        deadlineAt,
        deadlineMs: effectiveDeadlineMs,
      });
      if (answer.kind === 'cancelled') return { kind: 'cancelled' };
      if (answer.kind === 'deadline') return { kind: 'deadline' };
      if (answer.kind === 'unreachable') {
        warn(`[mcp] /rpc 连不上：${answer.message}`);
        return { kind: 'unreachable' };
      }
      if (typeof answer.payload.ok === 'boolean') return { kind: 'response', result: answer.payload };
      warn(`[mcp] /rpc 回了非契约信封（HTTP ${answer.status}）`);
      return { kind: 'unreachable' };
    },
  });
}
