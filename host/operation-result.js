/**
 * The parts of an operation result that every surface shares.
 *
 * Every surface that exposes `SerialLogService` shares this vocabulary: the
 * action dispatcher (`host/actions.js`), the four agent tools (`agent-tool`,
 * `session-tool`, `ssh-tool`, `flash-tool`), and the standalone CLI. Each one
 * had grown its own copy of the same predicates and projections, and the copies
 * had drifted: three different error-code allowlists meant the same service
 * error kept its code on one surface and lost it on another.
 *
 * Argument parsing and action dispatch stay in each surface — those genuinely
 * differ. Only the shared vocabulary lives here.
 */

import { SCOPE_LEVELS, projectKeyProblem, resolveScope } from './project-scope.js';

/**
 * Error-code prefixes the Host owns.
 *
 * A code carrying one of these came from the service layer (or from the tool
 * layer below it) and is worth surfacing verbatim. Anything else — a Node
 * `ENOENT`, a library-specific code — must not reach a caller as if it were a
 * domain error, so `serviceErrorCode` replaces it with the caller's fallback.
 */
export const SERVICE_ERROR_PREFIXES = Object.freeze([
  'session/',
  'port/',
  'device/',
  'ssh/',
  'terminal/',
  'flash/',
  'tool/',
  'host/',
  'logs/',
]);

/**
 * Error code → family.
 *
 * `SERVICE_ERROR_PREFIXES` answers "which codes are the Host's own"; this table
 * answers "who gave this code". Both answers used to be spelled out inline at
 * every entry that wanted to keep a code (`code.startsWith('ssh/') ||
 * code.startsWith('session/')` in four RPC routes, `startsWith('device/')` in
 * the flash tool), so "which families does one SSH terminal operation accept"
 * had several answers. Entries now pick a family; the boundary lives here.
 *
 * `terminal`/`flash`/`tool` have no key on purpose: those families pass through
 * whole (`SERVICE_ERROR_PREFIXES`) and need no narrowing.
 */
export const ERROR_CODE_FAMILIES = Object.freeze({
  session: Object.freeze(['session/']),
  ssh: Object.freeze(['ssh/']),
  device: Object.freeze(['device/']),
  port: Object.freeze(['port/']),
  host: Object.freeze(['host/']),
  logs: Object.freeze(['logs/']),
});

/**
 * The families one SSH terminal operation can receive.
 *
 * Both layers speak: the session layer reports `session/*` (close timeouts,
 * unknown ids) and the transport reports `ssh/*` (auth, host key). Both are
 * worth surfacing verbatim, and which two those are is a fact about the SSH
 * terminal, not about any single route — so it is composed here once.
 */
export const SSH_TERMINAL_CODE_FAMILIES = Object.freeze([
  ...ERROR_CODE_FAMILIES.ssh,
  ...ERROR_CODE_FAMILIES.session,
]);

/** The message of a thrown value, without assuming it is an `Error`. */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * User-facing copy for the codes whose raw host message tells the panel the
 * wrong story.
 *
 * The shell titles a code it knows and then
 * appends `code · message`, which is where the panel, the CLI JSON and every
 * agent tool read the same sentence. For `session/close-timeout` that message
 * is this curated line, not host English: the driver still holds the COM
 * handle, so "无法打开会话" plus an English stack-wording tells the user the
 * wrong story. Codes, fields and the RPC shape are unchanged; presentation only.
 */
const OPERATION_ERROR_COPY = Object.freeze({
  'session/close-timeout': '串口关闭超时：驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。',
  'session/worker-close-timeout': '串口关闭超时：负责读写串口的子进程没有退出，串口句柄还没交还，这次断开没有真正完成。请稍后再试一次；仍然失败请重启宿主。',
});

/**
 * The machine-readable reason a failure was given, when the thrower knows one.
 *
 * `details` was already carried by `SerialSessionError` and then dropped by
 * every surface that rebuilt the failure as `(code, message)`, so a log line
 * said only `session/close-timeout` and could not tell a COM handle the driver
 * never released from a port that never opened. Callers that pass no details
 * come out exactly as before (`undefined`, and `failure` omits the key).
 *
 * @param {unknown} error
 * @returns {{ cause: string } | undefined}
 */
export function errorDetails(error) {
  if (error === null || typeof error !== 'object') return undefined;
  const own = error.details !== null && typeof error.details === 'object' ? error.details : null;
  const cause = own?.cause ?? (error.cause instanceof Error ? error.cause.name : error.cause);
  if (typeof cause !== 'string' || cause === '') return undefined;
  // `fields` 是驱动拒绝某一项参数时的结构化清单（serial.configure），与 cause 一起透出；
  // 其余 details 键仍不进信封，避免把任意负载当契约字段漏出去。
  const fields = Array.isArray(own?.fields)
    ? own.fields.filter((field) => typeof field === 'string' && field !== '')
    : [];
  const details = { cause };
  if (fields.length > 0) details.fields = fields;
  // 背压未提交拒写的结构化分类仅按白名单透出，避免任意 details 键进入信封。
  if (cause === 'DriverBackpressure') {
    if (own?.limitKind === 'stream-high-watermark' || own?.limitKind === 'driver-in-flight') {
      details.limitKind = own.limitKind;
    }
    if (own?.submitted === false) details.submitted = false;
  }
  return details;
}

/** The message to show for a service error: curated copy first, raw text second. */
export function operationErrorMessage(error) {
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : null;
  const copy = code === null ? undefined : OPERATION_ERROR_COPY[code];
  return typeof copy === 'string' ? copy : errorMessage(error);
}

/**
 * A failed operation result.
 *
 * `options.details` is the service error's own detail payload and stays inside
 * `error`; every other key lands on the result itself, which is where a surface
 * reports the session or state a caller needs in order to react. `details` is
 * omitted rather than sent as `{}` when the error carries none, so a caller can
 * tell "no details" from "empty details".
 *
 * @param {string} code
 * @param {string} message
 * @param {{ details?: object, [extra: string]: unknown }} [options]
 * @returns {{ ok: false, error: { code: string, message: string, details?: object } }}
 */
export function failure(code, message, options = {}) {
  const { details, ...extra } = options ?? {};
  const error = { code, message };
  if (details !== null && typeof details === 'object') error.details = details;
  return { ok: false, error, ...extra };
}

/**
 * 阶段 1B F2：取消链与操作登记表共用的一套信封。
 *
 * **不新增错误码族/码**（§4.6 的 9 个 host/* 契约码与 9 个前缀清单都冻结）：
 * - `session/aborted`：取消（或期限到点）后驱动在安全点确认的终态（原本就用于
 *   "等待期间被中止"；`cancelled: true` / `timeout: true` 顶层标记区分主动取消与期限）；
 * - `session/already-active`：同请求号同参数摘要的重试，前一次仍在执行（`details.reason`
 *   固定 `operation-in-progress`，调用方不必只靠码判断）；
 * - `session/validation-failed`：同请求号但参数/发起者变了（参数错只有一个码，B1），
 *   `details.reason` 固定 `operation-mismatch`；
 * - `host/internal`：已知终态超过登记表可保留的大小（主机内部的可重放能力不足），只报
 *   "有过结果但无法重放"，不重跑操作。
 */
export const CANCELLED_CODE = 'session/aborted';
export const DEADLINE_EXCEEDED_CODE = 'session/aborted';
export const OPERATION_IN_PROGRESS_CODE = 'session/already-active';
export const OPERATION_MISMATCH_CODE = 'session/validation-failed';
export const OPERATION_RESULT_UNAVAILABLE_CODE = 'host/internal';

/** 统一取消终态：所有被取消的操作都回这一个信封（细节只进 `details`）。 */
export function cancelledResult({ operationId, reason } = {}) {
  const details = {};
  if (typeof reason === 'string' && reason !== '') details.reason = reason;
  if (typeof operationId === 'string' && operationId !== '') details.operationId = operationId;
  const result = failure(CANCELLED_CODE, 'operation cancelled', Object.keys(details).length === 0 ? {} : { details });
  return { ...result, cancelled: true };
}

/** 调用方等待期限到点的终态（不是取消：写入类操作仍按自己的安全策略收尾）。 */
export function deadlineExceededResult({ operationId, deadlineAt } = {}) {
  const details = { reason: 'deadline' };
  if (typeof operationId === 'string' && operationId !== '') details.operationId = operationId;
  if (Number.isFinite(deadlineAt)) details.deadlineAt = deadlineAt;
  const result = failure(DEADLINE_EXCEEDED_CODE, 'the caller stopped waiting at its deadline', { details });
  return { ...result, timeout: true };
}

/**
 * The error's own domain code when it has one, otherwise `fallback`.
 *
 * @param {{ code?: unknown } | null | undefined} error
 * @param {string} fallback
 * @param {readonly string[]} [prefixes] Narrow the accepted prefixes when a
 *   surface has a smaller vocabulary than the whole Host (the profile
 *   endpoints only speak `ssh/`).
 * @returns {string}
 */
export function serviceErrorCode(error, fallback, prefixes = SERVICE_ERROR_PREFIXES) {
  const code = error?.code;
  if (typeof code !== 'string') return fallback;
  return prefixes.some(prefix => code.startsWith(prefix)) ? code : fallback;
}

/**
 * The session's own description, or null when it cannot describe itself.
 *
 * @param {unknown} session
 * @returns {object | null}
 */
export function sessionInfo(session) {
  return typeof session?.getInfo === 'function' ? session.getInfo() : null;
}

/** @param {unknown} session @returns {string | null} */
export function sessionState(session) {
  return typeof session?.getState === 'function' ? session.getState() : null;
}

/** @param {unknown} session @returns {object | null} */
export function sessionStats(session) {
  return typeof session?.getStats === 'function' ? session.getStats() : null;
}

/** @param {unknown} session @returns {object | null} */
export function snapshotOf(session) {
  return typeof session?.getSnapshot === 'function' ? session.getSnapshot() : null;
}

/**
 * Provenance for a session the Agent opened.
 *
 * The DSH execution context has used several field names for the same two
 * facts, so this accepts all of them and keeps the first non-empty one. Human
 * opens do not go through here; they carry their own meta.
 *
 * @param {object} [exec] DSH execution context.
 * @returns {{ channel: 'tool', dshSessionId?: string, projectKey?: string }}
 */
export function executionSessionMeta(exec = {}) {
  const source = exec !== null && typeof exec === 'object' ? exec : {};
  const nested = source.session !== null && typeof source.session === 'object' ? source.session : {};
  // A DSH tool execution carries the owning Agent as `exec.agent`; its
  // `agent.session` is the caller Session and `session.header.cwd` is the
  // workspace. Without this branch every agent tool fell back to the default
  // project, so `profiles` returned nothing and agent-opened sessions landed
  // outside the panel's project.
  const agent = source.agent !== null && typeof source.agent === 'object' ? source.agent : {};
  const agentSession = agent.session !== null && typeof agent.session === 'object' ? agent.session : {};
  const agentHeader = agentSession.header !== null && typeof agentSession.header === 'object' ? agentSession.header : {};
  const dshSessionId = [
    source.sessionId,
    source.agentSessionId,
    nested.id,
    agentSession.id,
    agent.sessionId,
  ].find(value => typeof value === 'string' && value.trim() !== '');
  const projectKey = [
    source.projectKey,
    source.workspace,
    source.cwd,
    nested.projectKey,
    nested.workspace,
    agentHeader.cwd,
    agentSession.cwd,
  ].find(value => typeof value === 'string' && value.trim() !== '');
  return {
    channel: 'tool',
    ...dshSessionId === undefined ? {} : { dshSessionId: dshSessionId.trim() },
    ...projectKey === undefined ? {} : { projectKey: projectKey.trim() },
  };
}

/**
 * The source name a DSH tool execution reports for the session it opens.
 *
 * An external MCP/CLI client submits its name when it registers a token
 * (`--agent-name codex`, `clientInfo.name`), and the Host stores it on the
 * session. A built-in tool has no token identity: its execution context owns
 * the Agent (`exec.agent`), whose preset id is the closest submitted source.
 * When even that is absent the tool surface itself is the honest source, so
 * sessions created from DSH tools are labeled `dsh` instead of the anonymous
 * `ai`.
 *
 * @param {object} [exec] DSH execution context.
 * @returns {string}
 */
export function executionAgentName(exec = {}) {
  const source = exec !== null && typeof exec === 'object' ? exec : {};
  const agent = source.agent !== null && typeof source.agent === 'object' ? source.agent : {};
  const agentSession = agent.session !== null && typeof agent.session === 'object' ? agent.session : {};
  const agentHeader = agentSession.header !== null && typeof agentSession.header === 'object' ? agentSession.header : {};
  const submitted = [
    source.agentName,
    typeof source.agent === 'string' ? source.agent : undefined,
    typeof agent.name === 'string' ? agent.name : undefined,
    agentHeader.agentPreset,
  ].find(value => typeof value === 'string' && value.trim() !== '');
  return submitted === undefined ? 'dsh' : submitted.trim();
}

/**
 * The scope an agent tool acts in.
 *
 * The DSH Session is authoritative: the Host resolves its workspace from its own
 * session store, exactly like the RPC funnel does, so a tool cannot widen or
 * narrow what the agent sees by declaring a different project. `exec`'s own
 * project is only the fallback for an execution context with no Session.
 *
 * @param {object} [exec] DSH execution context.
 * @param {((dshSessionId: unknown) => string | null) | null} [resolveCallerScope]
 * @returns {Readonly<{ level: string, projectKey: string, dshSessionId: string | null }>}
 */
export function executionScope(exec = {}, resolveCallerScope = null) {
  const meta = executionSessionMeta(exec);
  const derived = typeof resolveCallerScope === 'function' ? resolveCallerScope(meta.dshSessionId) : null;
  const projectKey = typeof derived === 'string' && derived !== '' ? derived : meta.projectKey;
  return resolveScope({ projectKey, dshSessionId: meta.dshSessionId });
}

/**
 * 动作面交给烧录工具的可信作用域。P0-1：`exec.scope` 只能来自验证后的令牌，
 * 绝不能把 `exec` 里其它可能存在的 projectKey/workspace 当回退，否则默认桶
 * 会借任何执行上下文接管别的项目的会话。
 *
 * @param {object} [exec]
 * @returns {Readonly<{ level: string, projectKey: string, dshSessionId: string | null }>}
 */
export function trustedExecutionScope(exec = {}) {
  const source = exec !== null && typeof exec === 'object' ? exec : {};
  const raw = source.scope;
  // 先验证、后归一化：缺失 scope、未知 level、空/非法 projectKey 都不能被
  // resolveScope 的默认值悄悄归一成「默认项目」，否则直调就能绕过项目隔离。
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!SCOPE_LEVELS.includes(raw.level)) return null;
  if (projectKeyProblem(raw.projectKey) !== null) return null;
  return resolveScope({
    level: raw.level,
    projectKey: raw.projectKey,
    ...raw.dshSessionId === undefined ? {} : { dshSessionId: raw.dshSessionId },
  });
}
