/**
 * 动作面（§4.4 的 41 个动作）：`action 名 → 参数表 + 处理器`，一共一张登记表。
 *
 * **动作名一个都不在本文件里写出来**（G4）：登记表的键是短字母，名字按下标与 `ACTION_LIST`
 * 对齐（`ACTION_NAMES.HOST[0]` …）。这一条是刻意的——`host/actions.js` 里出现任何动作名字面量，
 * 就是冻结表的第二份副本，守卫会当场红。
 *
 * 三个约定写死在入口处，任何动作都不许自己再来一遍：
 *
 * 1. **作用域只由令牌给**（§4.1 K3 / §3.1 v4-B）：每个请求 `clientTokenOf(req)` 取一次原始令牌，
 *    `clientRegistry.authorize(token, hint)` 现取一次权威作用域；同一个返回值既用于越权判定，
 *    也原样作为 `{scope}` 交给服务方法。不缓存、不跨请求复用、不从 `params` 拼 `{level,projectKey}`、
 *    不对返回数组事后过滤——那三条都是"第二条过滤路径"（拆分文档陷阱二）。
 * 2. **参数错只有一个码**：`session/validation-failed`（§4.4 通用说明 / B1）。
 *    契约里不再有 `host/validation-failed`，这里也不再造新码。
 * 3. **错误包装只有一份**：`failure()` / `serviceErrorCode()` / `operationErrorMessage()` 都来自
 *    `host/operation-result.js`，各处理器只挑 fallback，不写第二套前缀表、不写 `code.startsWith`。
 *
 * 没接线的动作登记成 `null`：分派时回 `host/internal` 兜底失败，**绝不假装成功**。
 *
 * L3：只 import L0–L3。
 */

import {
  ACTION_LIST,
  ACTION_NAMES,
  CLIENT_KINDS,
  SHELL_CAPABILITY_NAMES,
  DEV_SESSION_MODEL_VERSION,
  PROTOCOL_VERSION,
  SCOPE_REQUIRED_CODE,
  SERIAL_READ_INCLUDE_VALUES,
  TIMEOUTS,
  VALIDATION_FAILED_CODE,
  operationDeadlineMs,
} from './protocol.js';
import {
  isSafeLogSegment,
  logSessionBaseName,
  MAX_LOG_READ_BYTES,
} from './log-archive.js';
import { MAX_RAW_READ_BYTES } from './raw-log.js';
import {
  ERROR_CODE_FAMILIES,
  cancelledResult,
  deadlineExceededResult,
  errorDetails,
  errorMessage,
  failure,
  operationErrorMessage,
  serviceErrorCode,
  sessionInfo,
  sessionStats,
  SSH_TERMINAL_CODE_FAMILIES,
  OPERATION_IN_PROGRESS_CODE,
  OPERATION_MISMATCH_CODE,
  OPERATION_RESULT_UNAVAILABLE_CODE,
} from './operation-result.js';
import {
  OPERATION_BEGIN,
  OPERATION_CANCEL_REASONS,
  OPERATION_POLICIES,
  createOperationRegistry,
  operationDigest,
} from './operation-registry.js';
import { parseSerialOpenOptions } from './serial-open-options.js';
// 字段级契约在 L0 `flash-parameters.js`（§4.4 C）：动作层读它的 FLASH_PARAMETERS，不另写一张表。
import { FLASH_PARAMETERS } from './flash-parameters.js';
import {
  lineEventOf,
  PRESENCE_EVENT_TYPES,
  SERIAL_EVENT_SOURCE_VALUES,
  SERIAL_WAIT_EVENT_TYPES,
} from './serial-event.js';
import { checkTransition, closingState } from './session-state.js';
import { normalizeSshOptions } from './ssh-options.js';
import { DEFAULT_EXEC_TIMEOUT_MS, execCommand, waitForTerminal } from './terminal-wait.js';
import { entryVisible, resolveProjectKey } from './project-scope.js';
import { isStrongPortIdentity, normalizeRequestedIdentity } from './port-catalog.js';
import { decodeWriteData } from './write-data.js';
import { DEFAULT_MAX_CHARS, DEFAULT_MAX_ROWS, screenPayload } from './terminal-text.js';
import { TOKEN_LENGTH } from './client-registry.js';
import { resolveClientIdentity } from './client-identity.js';
import {
  guardBlockAfter,
  guardNoticeMark,
  recordGuardBlock,
  GUARD_BLOCKED_CODE,
  GUARD_HINT,
} from './ssh-guard-audit.js';
// 批次 1A：Host 内部动作（devices.*/runs.*）。它们不在 30 个公开动作里，也不进 MCP；
// 只经 dispatchInternal 走同一套令牌/参数/信封管线。
import { INTERNAL_ACTION_PARAMS, INTERNAL_ROWS } from './device-actions.js';
// F7：能力声明装配表。驱动声明参数表与处理器，本文件只把行挂到 protocol.js 的名字上。
import { DRIVER_REGISTRY } from './driver-catalog.js';
// v2.0 五工具：五个 debug.* 动作走同一分派管线，但不占既有 30 个公开动作。
import { DEBUG_ROWS } from './debug-tool-actions.js';
import { DEBUG_ACTION_LIST, DEBUG_TOOL_ACTIONS } from './debug-tools-contract.js';
// item 326: optional logic analyzer tools share the same dispatch pipeline.
import { LOGIC_ROWS } from './logic-tool-actions.js';
import { LOGIC_ACTION_LIST, LOGIC_TOOL_ACTIONS } from './logic-contract.js';
// item 321: optional independent power tools share the same dispatch pipeline.
import { POWER_ROWS } from './power-tool-actions.js';
import { POWER_ACTION_LIST, POWER_CONTROL_ACTION, POWER_READ_ACTION, POWER_EVENTS_ACTION } from './power-contract.js';
import { createControlAuthorizer } from './control-authorizer.js';
import { ACTION_IMPACTS } from './host-policy.js';
import { observeSessionsWithDebug } from './session-observation.js';
import { DEBUG_TAKEOVER_ACTION } from './drivers/debug-takeover.js';
import {
  beginHostHardwareOperation,
  endHostHardwareOperation,
} from './update-activity-lease.js';

/** Δ1：`host.status` / `sessions.list` 的提示级别只接受这两个（§4.4 B、§9.2 Δ1）。 */
export const HINT_SCOPE_LEVELS = Object.freeze(['global', 'project']);

/** 这 41 个之外、或处理器缺席时的主机侧失败（不是参数错，不是越权）。 */
const INTERNAL = 'host/internal';

/**
 * 令牌形状（§4.1：43 字符 base64url）。长度来自 `host/client-registry.js` 的 `TOKEN_LENGTH`，
 * 这里只判"看起来像不像一块令牌"，**不判它是不是有效的**——那仍是 `scopeOf`/`authorize` 的事。
 */
const TOKEN_SHAPE = new RegExp(`^[A-Za-z0-9_-]{${TOKEN_LENGTH}}$`);

/** 授权点只可能给这两种码：令牌不对（`host/unauthorized`）与越权（`session/scope-required`）。 */
const AUTHORIZE_ERROR_PREFIXES = Object.freeze(['host/unauthorized', SCOPE_REQUIRED_CODE]);

/**
 * F2：取消策略按操作类别定，而不是"一刀切 abort"。
 *
 * - `serial.flash` 第二阶段起按可中止处理：执行中取消必须中止信号，由烧录工具回收 esptool
 *   进程树并在结果里明确 `executed:true, outcome:"unknown"`（绝不自动重试）；执行前取消
 *   是 `not-executed`，执行后取消只停等恢复/日志、不改写执行与校验结果。工具结果自带
 *   `executed` 时 `finalResultOf` 原样保留，不再被统一折成无上下文的取消信封；
 * - `host.shutdown`：关闭流程有自己的 60s 预算与落盘收尾，调用方断连不改变它。
 *
 * 其余动作（等待、读取、端口枚举、SSH exec/wait…）都用同一个可中止信号，取消后由分派器
 * 统一折成 `session/aborted`。名字按 `ACTION_NAMES` 的下标取，不在本文件重写动作名（G4）。
 *
 * v2.0 五工具也列入 FINISH：capture 的清理路径必须在取消/断连时仍完成恢复并如实报
 * `restore_failed`；若让分派器把它折成 `session/aborted`，恢复失败这一事实就被盖掉了。
 */
const FINISH_OPERATION_ACTIONS = Object.freeze([
  ACTION_NAMES.HOST[1],
  ...DEBUG_ACTION_LIST,
  ...LOGIC_ACTION_LIST,
]);

const operationPolicyOf = (action) => (FINISH_OPERATION_ACTIONS.includes(action)
  ? OPERATION_POLICIES.FINISH
  : OPERATION_POLICIES.ABORTABLE);

/** G4：动作 → RFC impact 白名单（read/write/control/pause/reset/power）。 */
function operationImpactsOf(action, params) {
  const safe = params !== null && typeof params === 'object' ? params : {};
  if (action === ACTION_NAMES.SERIAL[4]) {
    if (safe.action === 'flash' || safe.action === 'erase') {
      return safe.action === 'flash' && safe.resetAfter === 'hard' ? ['write', 'reset'] : ['write'];
    }
    if (safe.action === 'reset') return ['reset'];
    return ['read'];
  }
  if (action === 'debug.control') return ['control'];
  if (action === 'debug.inspect' || action === 'debug.trace') return ['read'];
  if (action === 'debug.session') {
    if (safe.action === 'launch') return ['write', 'control'];
    if (safe.action === 'attach') return ['control'];
    return safe.action === 'open' || safe.action === 'close' ? ['control'] : ['read'];
  }
  if (action === 'debug.experiment') return safe.action === 'plan' ? ['read'] : ['control'];
  if (action === LOGIC_TOOL_ACTIONS.logic_session) {
    return safe.action === 'open' || safe.action === 'close' ? ['control'] : ['read'];
  }
  if (action === LOGIC_TOOL_ACTIONS.logic_capture) return ['control'];
  if (action === LOGIC_TOOL_ACTIONS.logic_read || action === LOGIC_TOOL_ACTIONS.logic_edges) return ['read'];
  if (action === ACTION_NAMES.SERIAL[1] || action === ACTION_NAMES.SSH[2]) return ['write'];
  if (action === ACTION_NAMES.SERIAL[0] || action === ACTION_NAMES.SSH[0]
    || action === ACTION_NAMES.SESSIONS[4] || action === ACTION_NAMES.HOST[1]) return ['control'];
  if (action === 'serial.configure') return ['control'];
  if (typeof action === 'string' && action.startsWith('logs.')) return ['write'];
  if (typeof action === 'string' && action.startsWith('devices.')) return safe.action === 'status' ? ['read'] : ['read'];
  return ['read'];
}

function operationDevSessionIdOf(params) {
  const safe = params !== null && typeof params === 'object' ? params : {};
  for (const key of ['devSessionId', 'sessionId']) {
    if (typeof safe[key] === 'string' && safe[key].trim() !== '') return safe[key].trim();
  }
  return null;
}

function operationMetaOf({ action, params, scope, identity, services, requestId }) {
  const devSessionId = operationDevSessionIdOf(params);
  let binding = null;
  if (devSessionId !== null && typeof services?.sessions?.operationBindingOf === 'function') {
    try {
      binding = services.sessions.operationBindingOf(devSessionId, { scope });
    } catch {
      binding = null;
    }
  }
  const impacts = operationImpactsOf(action, params);
  const resources = [];
  if (devSessionId !== null) resources.push(`dev-session:${devSessionId}`);
  if (typeof binding?.channelId === 'string' && binding.channelId !== '') resources.push(`channel:${binding.channelId}`);
  resources.push(`action:${action}`);
  return {
    meta: {
      requestId: typeof requestId === 'string' && requestId !== '' ? requestId : null,
      projectKey: typeof scope?.projectKey === 'string' && scope.projectKey !== '' ? scope.projectKey : null,
      devSessionId: devSessionId ?? null,
      channelId: typeof binding?.channelId === 'string' ? binding.channelId : null,
      runId: null,
      generation: Number.isInteger(binding?.generation) ? binding.generation : null,
      actor: identity?.actor === 'human' || identity?.actor === 'agent' ? identity.actor : 'agent',
      authorization: {
        scope: {
          level: scope?.level ?? null,
          projectKey: typeof scope?.projectKey === 'string' ? scope.projectKey : null,
        },
        impact: [...impacts],
        expiresAt: null,
      },
      impact: impacts,
      resources,
      cancelPolicy: {
        mode: operationPolicyOf(action) === OPERATION_POLICIES.FINISH ? 'finish-at-safepoint' : 'abort-wait',
        releaseLeaseOnCancel: false,
      },
    },
    binding,
  };
}

/**
 * 操作的归属键：作用域 + 验证后的身份。
 *
 * 请求号是调用方给的，不能让另一个项目/另一种身份拿同一个号查回别人的结果；归属不同
 * 一律按"参数变化"拒绝（`session/validation-failed`），连"是否存在"都不透露。
 */
function operationOwnerOf(scope, identity) {
  return [
    scope?.level ?? '',
    scope?.level === 'project' ? (scope?.projectKey ?? '') : '',
    identity?.kind ?? '',
    identity?.actor ?? '',
  ].join('\u0000');
}

/** 调用方期限：没给就是按请求参数动态计算的总期限；给得过大按主机上限截断（回环连接，时钟域相同）。 */
function operationDeadlineOf(value, now, params = {}) {
  const limit = now() + TIMEOUTS.RPC_DEADLINE_MAX_MS;
  if (!Number.isFinite(value)) return now() + operationDeadlineMs(params);
  return Math.min(value, limit);
}

/**
 * 取消/期限只在**处理器自己没成功**时覆盖结果：
 * - 处理器返回成功 = 工作真的做完了，不能因为调用方先走就谎报"已取消"；
 * - 处理器返回失败 + 取消意图 = 调用方无法区分"被取消"与"真失败"，统一报取消终态。
 * `finish` 类操作不覆盖：它在安全点自己收尾，结果就是驱动给的那个。
 */
function finalResultOf(operation, result) {
  if (operation.policy === OPERATION_POLICIES.FINISH) return result;
  // 烧录等四轴结果：工具自己已经把 executed/outcome 写清楚（含执行中取消 -> unknown），
  // 分派器不能再用通用取消信封覆盖它，否则「已执行」会被改写成「未执行」。
  if (result !== null && typeof result === 'object' && typeof result.executed === 'boolean') return result;
  if (operation.cancelRequested !== true || result?.ok === true) return result;
  if (operation.deadlineExceeded === true) {
    return deadlineExceededResult({ operationId: operation.id, deadlineAt: operation.deadlineAt });
  }
  return cancelledResult({ operationId: operation.id, reason: operation.cancelReason ?? OPERATION_CANCEL_REASONS.CALLER });
}

/* ─────────────────────────── 参数表的小工具 ─────────────────────────── */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const nonEmptyString = (value, label) => (
  typeof value === 'string' && value.trim() !== '' ? null : `${label} 必须是非空字符串`
);

const optionalString = (value, label) => (value === undefined || typeof value === 'string' ? null : `${label} 必须是字符串`);

/**
 * 可选 `projectKey`（§4.4 F：它只是提示，K3）。
 *
 * `main` 的 `profileProjectKey()` 把 `null` 当"没给"（调用方 JSON 里缺省常被序列化成 null），
 * 空串/纯空白仍是形状错。只有日志清理那一行把空串也算"没给"（§4.4 E v4-D 写死），
 * 所以它用自己那份判据，不在这里放宽。
 */
const optionalProjectKey = (value, label) => (
  value === undefined || value === null || (typeof value === 'string' && value.trim() !== '')
    ? null
    : `${label} 必须是非空字符串`
);

const optionalInteger = (value, label) => (value === undefined || Number.isInteger(value) ? null : `${label} 必须是整数`);

const optionalBoolean = (value, label) => (value === undefined || typeof value === 'boolean' ? null : `${label} 必须是布尔值`);

const requiredString = (value, label) => (typeof value === 'string' ? null : `${label} 必须是字符串`);

const sessionIdProblem = (value) => nonEmptyString(value, 'devSessionId');

const opaqueCursorProblem = (value, label = 'cursor') => (
  value === undefined
  || (typeof value === 'string' && value.trim() !== '' && value.length <= 4096)
    ? null
    : `${label} 必须是不透明非空字符串`
);

const persistentPageLimitProblem = (value, label = 'limit') => (
  value === undefined || (Number.isInteger(value) && value >= 1 && value <= 200)
    ? null
    : `${label} 必须是 1–200 的整数`
);

const profileIdProblem = (value) => nonEmptyString(value, 'profileId');

/**
 * `serial.write` / `ssh.write` 共用的写入表：`data` 的解码走 `decodeWriteData`（一个词表，不另写一套）。
 *
 * 表里的 `data` 检查就是解码器的结论——编码名、字节数上限、空写入都由它裁。
 */
const writeParams = () => ({
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  data: (p) => {
    const decoded = decodeWriteData({ data: p?.data, encoding: p?.encoding });
    return decoded.ok ? null : decoded.message;
  },
  encoding: (p) => {
    if (p.encoding === undefined || p.encoding === null) return null;
    // 只验编码名：用字节数组（encoding 对数组无意义）调用同一个解码器，避免拿 'x' 当
    // 样本把合法的 hex/base64 编码误判成数据错。
    const decoded = decodeWriteData({ data: [0], encoding: p.encoding });
    return decoded.ok ? null : decoded.message;
  },
});

/** 写入时交给服务的字节（解码器已经验过，这里只取结果）。 */
const writeBytes = (params) => decodeWriteData({ data: params.data, encoding: params.encoding }).bytes;

/**
 * 提示对象（`params.scope`）：只接受 `level` / `projectKey`，**只作比对提示**（K3 第 1 条）。
 *
 * `level` 在 Δ1 里只接受 `global` / `project`；`level:'session'` 与任何未知级别都是
 * `session/validation-failed`，**不静默回落 project**。这里判的是"提示的形状"；
 * "这把令牌能否满足这个提示"是 `authorize()` 的事（越权 → `session/scope-required`）。
 */
function hintProblem(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) return 'scope 必须是一个对象';
  const { level, projectKey } = value;
  if (level !== undefined && level !== null) {
    if (typeof level !== 'string' || !HINT_SCOPE_LEVELS.includes(level)) {
      return `scope.level 只接受 ${HINT_SCOPE_LEVELS.join(' / ')}，收到 ${JSON.stringify(level)}`;
    }
  }
  if (projectKey !== undefined && projectKey !== null) return nonEmptyString(projectKey, 'scope.projectKey');
  return null;
}

/* ─────────────────────────── 结果包装 ─────────────────────────── */

const ok = (value) => ({ ok: true, value });

const validationFailure = (message) => failure(VALIDATION_FAILED_CODE, message);

/** 服务层的可识别错误原样带码与 `details`；底噪（`ENOENT`、宿主码）兜成 fallback。 */
function serviceFailure(error, fallback, prefixes = undefined) {
  const code = prefixes === undefined
    ? serviceErrorCode(error, fallback)
    : serviceErrorCode(error, fallback, prefixes);
  return failure(code, operationErrorMessage(error), { details: errorDetails(error) });
}

/** 授权点的失败：令牌不对是 `host/unauthorized`，与绑定值冲突是 `session/scope-required`。 */
const authorizeFailure = (error) => failure(
  serviceErrorCode(error, 'host/unauthorized', AUTHORIZE_ERROR_PREFIXES),
  errorMessage(error),
);

/** 处理器缺席：`host/internal`，绝不假装成功。 */
const unwired = (action) => failure(INTERNAL, `动作 ${action} 的处理器尚未接线`);

/* ─────────────────────────── 会话投影与作用域取值 ─────────────────────────── */

/**
 * 一条会话的对外投影（§3.1）。打开类动作的返回同样经 `listSessions({scope})` 取单条，
 * 保证 `name` / `sessionType` 的合成只有服务层那一处（§4.4 C 末段）。
 *
 * 只读**本次请求现取**的那个 scope；拿不到就回 `null`，由调用方决定报什么码。
 */
function sessionProjection(services, sessionId, scope) {
  const service = services.sessions;
  if (service === null || typeof service?.listSessions !== 'function') return null;
  const sessions = service.listSessions({ scope });
  if (!Array.isArray(sessions)) return null;
  for (const entry of sessions) {
    if (entry?.id === sessionId) return entry;
  }
  return null;
}

/** 按会话种类取会话对象；两条取法都把同一个 scope 带下去。 */
function sessionOf(services, sessionId, scope, sessionType) {
  const service = services.sessions;
  if (service === null || typeof service !== 'object') return null;
  if (sessionType === 'ssh') {
    return typeof service.getSshTerminalSession === 'function' ? service.getSshTerminalSession(sessionId, { scope }) : null;
  }
  return typeof service.getSession === 'function' ? service.getSession(sessionId, { scope }) : null;
}

/** 会话种类取自投影（`sessionType`）；不在自己作用域里的会话回 `null`（与"不存在"同形）。 */
const sessionTypeOf = (services, sessionId, scope) => sessionProjection(services, sessionId, scope)?.sessionType ?? null;

/** 打开类动作的返回：经 `listSessions({scope})` 取单条投影（§4.4 C 末段）；取不到就退回服务给的 info。 */
function openedSession(ctx, session) {
  const info = sessionInfo(session);
  const id = info?.id;
  const projection = typeof id === 'string' ? sessionProjection(ctx.services, id, ctx.scope) : null;
  if (projection !== null) return projection;
  return info;
}

/** 会话不在自己作用域里（与不存在同形）：包成 `session/not-found`，不区分"别人的"与"没有的"。 */
function notFound(sessionId) {
  return failure('session/not-found', `No active session ${sessionId}`);
}

/** 按投影的 `sessionType` 解析会话对象；找不到就 `null`。 */
function resolveSession(ctx, sessionId) {
  const sessionType = sessionTypeOf(ctx.services, sessionId, ctx.scope);
  if (sessionType === null) return null;
  return sessionOf(ctx.services, sessionId, ctx.scope, sessionType);
}

/**
 * SSH 动作的会话对象：它必须是 SSH 终端（`getSshTerminalSession`），串口会话在这里也是 `not-found`。
 * 守卫边界（§4.4 D）：动作层只转发，判命令是 `SshTerminalSession` + `host/ssh-command-guard.js` 的事。
 */
function resolveSshSession(ctx, sessionId) {
  const service = ctx.services.sessions;
  if (service === null || typeof service?.getSshTerminalSession !== 'function') return null;
  return service.getSshTerminalSession(sessionId, { scope: ctx.scope });
}

/** SSH 终端屏幕快照 → §4.4 D `ssh.snapshot` 的形状：直接复用工具面的 `screenPayload`。 */
function snapshotPayload(session, snapshot, options = {}) {
  return screenPayload(session, snapshot, {
    maxRows: options.maxRows ?? DEFAULT_MAX_ROWS,
    maxChars: options.maxChars ?? DEFAULT_MAX_CHARS,
  });
}

/** 回退给失败信封的码族：SSH 终端动作只认 `ssh/*` + `session/*`（`main` 的同一份组合）。 */
const sshCode = (error, fallback) => serviceErrorCode(error, fallback, SSH_TERMINAL_CODE_FAMILIES);

/**
 * `logs.*` / 报告动作的项目键：项目级令牌只能用绑定项目；root（壳）必须显式给出真实项目键
 * （D9：缺省/空白/`uncategorized` 一律参数校验失败，不再落 `uncategorized` 或 global）。
 *
 * 与令牌冲突的提示早在 `authorize()` 就被拒成 `session/scope-required`，这里只取值。
 */
const projectKeyOf = (ctx) => (ctx.scope.level === 'project' ? ctx.scope.projectKey : resolveProjectKey(ctx.params?.projectKey));

/** D9：root/CLI 的日志与报告动作也必须显式给出真实项目键；错误折成参数校验失败，不漏成 host/internal。 */
function explicitProjectKeyOf(ctx) {
  try {
    return { projectKey: projectKeyOf(ctx) };
  } catch (error) {
    return { failure: validationFailure(operationErrorMessage(error)) };
  }
}

/* ─────────────────────────── 41 个动作的参数表 ─────────────────────────── */

/** `serial.open` 的每个字段都过同一套词汇表（`parseSerialOpenOptions`，一个字段都不改）。 */
const serialOpenProblem = (params) => {
  const parsed = parseSerialOpenOptions(params);
  return parsed.ok ? null : parsed.message;
};

/**
 * `serial.open` 的可选 `name`（§4.4 C / §3.5）：`trim` 后 **0–40**、去控制字符。
 *
 * 与改名的 `cleanName`（1–40、空串拒绝）只差一个下界：打开时空串/纯空白**不是错**，
 * 它表示"没给名字"，由主机的 `nextFallbackName` 填兜底。超过 40 则像 `ssh.open` 的
 * `name` 一样是参数错——不静默截断，否则调用方以为存进去的是它给的那一串。
 */
const openNameProblem = (value) => {
  if (value === undefined) return null;
  if (typeof value !== 'string') return 'name 必须是字符串';
  if (value.length > 40) return 'name 必须是 0–40 个字符';
  const cleaned = stripControlChars(value).trim();
  return cleaned.length > 40 ? 'name 必须是 0–40 个字符' : null;
};

/**
 * 冻结参数表：键即 §4.4 "参数"列的参数名，值是该行的校验（返回问题描述或 `null`）。
 *
 * 每个动作只写一份：`ACTION_PARAMS[action]` 就是分派器入口用的那一张，不另建副本。
 * 参数名拼写、必填/可选的界线都以这张表为准（C7 的表驱动测试逐行核对 §4.4）。
 */
const TIMELINE_MAX_REPORT_DEVICES = 8;
const timelineTimeProblem = (value, label) => {
  if (value === undefined) return null;
  if (Number.isInteger(value) && value >= 0) return null;
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Date.parse(value))) return null;
  return `${label} 必须是 ISO 时间或非负毫秒整数`;
};
const P_HOST_STATUS = {
  scope: (p) => hintProblem(p?.scope),
  deviceId: (p) => (p?.deviceId === undefined ? null : nonEmptyString(p.deviceId, 'deviceId')),
  stableId: (p) => (p?.stableId === undefined ? null : nonEmptyString(p.stableId, 'stableId')),
  stableIds: (p) => {
    if (p?.stableIds === undefined) return null;
    if (!Array.isArray(p.stableIds) || p.stableIds.length < 1 || p.stableIds.length > TIMELINE_MAX_REPORT_DEVICES) {
      return `stableIds 必须是 1–${TIMELINE_MAX_REPORT_DEVICES} 个非空字符串`;
    }
    return p.stableIds.every((item) => typeof item === 'string' && item.trim() !== '')
      ? null
      : 'stableIds 必须是 1–8 个非空字符串';
  },
  from: (p) => timelineTimeProblem(p?.from, 'from'),
  to: (p) => timelineTimeProblem(p?.to, 'to'),
  sinceSeq: (p) => (p?.sinceSeq === undefined || (Number.isInteger(p.sinceSeq) && p.sinceSeq >= 0)
    ? null
    : 'sinceSeq 必须是非负整数'),
  sinceCursor: (p) => (p?.sinceCursor === undefined || (Number.isInteger(p.sinceCursor) && p.sinceCursor >= 0)
    ? null
    : 'sinceCursor 必须是非负整数'),
  verifyEvidence: (p) => optionalBoolean(p?.verifyEvidence, 'verifyEvidence'),
  expectedFirmwareSha256: (p) => (p?.expectedFirmwareSha256 === undefined
    || (typeof p.expectedFirmwareSha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(p.expectedFirmwareSha256))
    ? null
    : 'expectedFirmwareSha256 必须是 64 位十六进制 SHA-256'),
};
const P_HOST_SHUTDOWN = {
  reason: (p) => optionalString(p?.reason, 'reason'),
};
const P_HOST_WINDOW_SHOW = {};

const P_SESSIONS_LIST = {
  scope: (p) => hintProblem(p?.scope),
  groupByWorkspace: (p) => optionalBoolean(p?.groupByWorkspace, 'groupByWorkspace'),
  devSessionId: (p) => (p?.devSessionId === undefined ? null : sessionIdProblem(p.devSessionId)),
  cursor: (p) => opaqueCursorProblem(p?.cursor),
  limit: (p) => persistentPageLimitProblem(p?.limit),
};
const P_SESSIONS_GET = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  include: (p) => (p?.include === undefined
    || (Array.isArray(p.include) && p.include.every((item) => item === 'stats'))
    ? null
    : "include 只能是 ['stats']"),
};
const P_SESSIONS_ACTIVATE = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
};
const P_SESSIONS_RENAME = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  name: (p) => requiredString(p?.name, 'name'),
};
const P_SESSIONS_CLOSE = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
};
const P_SESSIONS_RETRY = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
};

// 打开词汇表全部交给 `parseSerialOpenOptions`（§4.4 C：一个字段都不改）。
const P_SERIAL_OPEN = {
  path: () => serialOpenProblem,
  baudRate: () => serialOpenProblem,
  dataBits: () => serialOpenProblem,
  parity: () => serialOpenProblem,
  stopBits: () => serialOpenProblem,
  flow: () => serialOpenProblem,
  rts: () => serialOpenProblem,
  dtr: () => serialOpenProblem,
  stableId: () => serialOpenProblem,
  absenceTimeoutMs: () => serialOpenProblem,
  waitForDeviceMs: () => serialOpenProblem,
  reconnectDelaysMs: () => serialOpenProblem,
  maxLines: () => serialOpenProblem,
  maxBytes: () => serialOpenProblem,
  // §3.5：打开时的 `name` 可选，空串/纯空白 = 缺省（由主机填兜底名）。
  // 它**不进** `parseSerialOpenOptions`（§4.4 C 明令），校验只在 `openNameProblem` 一处。
  name: (p) => openNameProblem(p?.name),
  workspaceDevSessionId: (p) => optionalString(p?.workspaceDevSessionId, 'workspaceDevSessionId'),
  targetDeviceId: (p) => optionalString(p?.targetDeviceId, 'targetDeviceId'),
};
const P_SERIAL_WRITE = writeParams();
const P_SERIAL_READ = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  cursor: (p) => optionalInteger(p?.cursor, 'cursor'),
  maxBytes: (p) => optionalInteger(p?.maxBytes, 'maxBytes'),
  offsetBytes: (p) => (p?.offsetBytes === undefined || (Number.isInteger(p.offsetBytes) && p.offsetBytes >= 0)
    ? null
    : 'offsetBytes 必须是非负整数'),
  maxLines: (p) => (p?.maxLines === undefined || (Number.isInteger(p.maxLines) && p.maxLines > 0)
    ? null
    : 'maxLines 必须是正整数'),
  waitMs: (p) => (p?.waitMs === undefined
    || (Number.isInteger(p.waitMs) && p.waitMs >= 0 && p.waitMs <= TIMEOUTS.SERIAL_READ_WAIT_MAX_MS)
    ? null
    : `waitMs 必须是不超过 ${TIMEOUTS.SERIAL_READ_WAIT_MAX_MS} 的非负整数`),
  include: (p) => (p?.include === undefined || SERIAL_READ_INCLUDE_VALUES.includes(p.include)
    ? null
    : `include 必须是 ${SERIAL_READ_INCLUDE_VALUES.join('/')} 之一`),
  source: (p) => (p?.source === undefined || SERIAL_EVENT_SOURCE_VALUES.includes(p.source)
    ? null
    : `source 必须是 ${SERIAL_EVENT_SOURCE_VALUES.join('/')} 之一`),
  roundId: (p) => (p?.roundId === undefined ? null : nonEmptyString(p.roundId, 'roundId')),
  eventCursor: (p) => opaqueCursorProblem(p?.eventCursor, 'eventCursor'),
  eventLimit: (p) => persistentPageLimitProblem(p?.eventLimit, 'eventLimit'),
};
const P_SERIAL_SNAPSHOT = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  maxLines: (p) => (p?.maxLines === undefined || (Number.isInteger(p.maxLines) && p.maxLines > 0)
    ? null
    : 'maxLines 必须是正整数'),
};
/**
 * 字段级契约是 `host/flash-tool.js` 的 `PARAMETERS`，动作层不复制一份、也不另解释（§4.4 C）。
 *
 * 每个键刻意写成一行（而不是 `Object.fromEntries` 循环）：C7 的表驱动守则按"源码里
 * 每个参数一行"逐行核对 §4.4，循环生成的表它看不见，等于给动作面开了一条绕过守则的路。
 * 除 `devSessionId` 的逐 action 必填外，值一律 `() => null`：字段校验由 flash-tool 自己做，
 * 动作面只登记"这些字段我收"并拦住缺少显式目标的 probe/plan/flash/erase/reset。
 */
const FLASH_TARGET_ACTIONS = new Set(['probe', 'plan', 'flash', 'erase', 'reset']);
const flashDevSessionIdProblem = (p) => {
  const required = FLASH_TARGET_ACTIONS.has(p?.action);
  if (!required && p?.devSessionId === undefined) return null;
  return typeof p?.devSessionId === 'string' && p.devSessionId.trim() !== ''
    ? null
    : 'devSessionId 必须是非空字符串';
};
const P_SERIAL_FLASH = {
  action: () => null,
  portPath: () => null,
  devSessionId: (p) => flashDevSessionIdProblem(p),
  firmwarePath: () => null,
  offset: () => null,
  format: () => null,
  dryRun: () => null,
  sha256: () => null,
  expectedSha256: () => null,
  expectedChip: () => null,
  baudRate: () => null,
  verify: () => null,
  timeoutMs: () => null,
  waitForDeviceMs: () => null,
  resetAfter: () => null,
  bootLogMs: () => null,
  resetTimeoutMs: () => null,
  resumeTimeoutMs: () => null,
  layout: () => null,
  sourceElf: () => null,
  summary: () => null,
};

// 守则：这张表不能悄悄少收一个契约字段。`PARAMETERS` 加字段而这里没跟，启动期就炸。
if (Object.keys(P_SERIAL_FLASH).some((name) => !(name in FLASH_PARAMETERS.properties))) {
  throw new TypeError('host/actions.js 的 serial.flash 参数表收了 PARAMETERS 之外的字');
}
for (const name of Object.keys(FLASH_PARAMETERS.properties)) {
  if (!(name in P_SERIAL_FLASH)) {
    throw new TypeError(`host/actions.js 的 serial.flash 参数表漏了 PARAMETERS 的字段 ${name}`);
  }
}

/** `serial.wait`：必须显式给出 devSessionId；绝不按 stableId 或默认最新会话选会话。 */
const P_SERIAL_WAIT = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  event: (p) => (p?.event === undefined || SERIAL_WAIT_EVENT_TYPES.includes(p.event)
    ? null
    : `event 必须是 ${SERIAL_WAIT_EVENT_TYPES.join('/')} 之一`),
  afterCursor: (p) => (p?.afterCursor === undefined || (Number.isInteger(p.afterCursor) && p.afterCursor >= 0)
    ? null
    : 'afterCursor 必须是非负整数'),
  timeoutMs: (p) => (p?.timeoutMs === undefined
    || (Number.isInteger(p.timeoutMs) && p.timeoutMs >= 1 && p.timeoutMs <= 60000)
    ? null
    : 'timeoutMs 必须是 1–60000 的整数'),
  match: (p) => {
    if (p?.match === undefined) return null;
    if (!isPlainObject(p.match)) return 'match 必须是对象';
    const keys = Object.keys(p.match);
    if (keys.some((key) => key !== 'contains')) return 'match 只接受 contains';
    const contains = p.match.contains;
    if (typeof contains !== 'string' || contains.length < 1 || contains.length > 128) {
      return 'match.contains 必须是 1–128 字符的字符串';
    }
    return null;
  },
};

/**
 * `serial.raw.read`（§4.4 C）：`byteOffset` 是 `raw.bin` 的**文件偏移**（不是逻辑流偏移），
 * `maxBytes` 上限与 `MAX_RAW_READ_BYTES` 同源；缺省值由归档层给（64 KiB）。
 * D7：已删除 `mode` 参数与 `mode:"file"` 宿主路径返回；只回 base64 页与不透明引用。
 */
const P_SERIAL_RAW_READ = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  byteOffset: (p) => (p?.byteOffset === undefined
    || (Number.isInteger(p.byteOffset) && p.byteOffset >= 0)
    ? null
    : 'byteOffset 必须是非负整数'),
  maxBytes: (p) => (p?.maxBytes === undefined
    || (Number.isInteger(p.maxBytes) && p.maxBytes >= 1 && p.maxBytes <= MAX_RAW_READ_BYTES)
    ? null
    : `maxBytes 必须是 1–${MAX_RAW_READ_BYTES} 的整数`),
  // D7：不再接受 mode（尤其 mode:"file"）；显式传了就是参数错，不回宿主路径。
  mode: (p) => (p?.mode === undefined ? null : 'mode 已移除：serial.raw.read 不再返回宿主路径'),
};

/**
 * `ssh.open`：直连要 `host` + `user`；给了 `profileId` 时连接字段由档案补。
 * `agent` / `project` **不是参数**（K3），传了就是参数错（不产生任何授权）。
 */
const P_SSH_OPEN = {
  host: (p) => (p.host === undefined || p.profileId !== undefined ? null : nonEmptyString(p.host, 'host')),
  port: (p) => (p.port === undefined || (Number.isInteger(p.port) && p.port >= 1 && p.port <= 65535)
    ? null
    : 'port 必须是 1–65535 的整数'),
  user: (p) => (p.user === undefined || p.profileId !== undefined ? null : nonEmptyString(p.user, 'user')),
  identityFile: (p) => optionalString(p?.identityFile, 'identityFile'),
  password: (p) => optionalString(p?.password, 'password'),
  profileId: (p) => (p?.profileId === undefined ? null : profileIdProblem(p.profileId)),
  managedKey: (p) => optionalBoolean(p?.managedKey, 'managedKey'),
  // §3.5：打开时的 `name` 与 `serial.open` 同一判据（openNameProblem）——trim 后 0–40、
  // 去控制字符，空串/纯空白 = 缺省（服务侧落兜底名），不是只查"必须是字符串"。
  name: (p) => openNameProblem(p?.name),
  workspaceDevSessionId: (p) => optionalString(p?.workspaceDevSessionId, 'workspaceDevSessionId'),
  targetDeviceId: (p) => optionalString(p?.targetDeviceId, 'targetDeviceId'),
};

/**
 * `ssh.open` 的条件必填：没有 `profileId` 时直连必须给 `host` + `user`（§4.4 D）。
 *
 * 名字取自 `protocol.js` 的动作表（动作名不许在这里写字面量）。
 */
const SSH_OPEN_DIRECT_REQUIREMENTS = Object.freeze(['host', 'user']);
const SSH_OPEN_ACTION = ACTION_NAMES.SSH[0];
const P_SSH_WRITE = writeParams();
const P_SSH_EXEC = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  command: (p) => requiredString(p?.command, 'command'),
  timeoutMs: (p) => optionalInteger(p?.timeoutMs, 'timeoutMs'),
  maxChars: (p) => optionalInteger(p?.maxChars, 'maxChars'),
  sentinel: (p) => (p?.sentinel === undefined || typeof p.sentinel === 'boolean' || typeof p.sentinel === 'string'
    ? null
    : 'sentinel 必须是布尔值或哨兵串'),
};
const P_SSH_SNAPSHOT = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  maxRows: (p) => optionalInteger(p?.maxRows, 'maxRows'),
  maxChars: (p) => optionalInteger(p?.maxChars, 'maxChars'),
};
const P_SSH_READ = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  // 按"键存在"判：缺省（含 undefined）就是没给，给了才看取值。
  mode: (p) => (p.mode === undefined || ['screen', 'transcript'].includes(p.mode)
    ? null
    : "mode 必须是 'screen' | 'transcript'"),
  limit: (p) => optionalInteger(p?.limit, 'limit'),
};
const P_SSH_WAIT = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  pattern: (p) => optionalString(p?.pattern, 'pattern'),
  timeoutMs: (p) => (p?.timeoutMs === undefined
    || (Number.isInteger(p.timeoutMs) && p.timeoutMs >= 0 && p.timeoutMs <= TIMEOUTS.SSH_WAIT_MAX_MS)
    ? null
    : `timeoutMs 必须是不超过 ${TIMEOUTS.SSH_WAIT_MAX_MS} 的非负整数`),
};
const P_SSH_INTERRUPT = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
};
const P_SSH_RESIZE = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
  cols: (p) => (Number.isInteger(p?.cols) && p.cols >= 1 && p.cols <= 1000 ? null : 'cols 必须是 1–1000 的整数'),
  rows: (p) => (Number.isInteger(p?.rows) && p.rows >= 1 && p.rows <= 1000 ? null : 'rows 必须是 1–1000 的整数'),
};

const P_LOGS_SESSIONS = {
  projectKey: (p) => optionalProjectKey(p?.projectKey, 'projectKey'),
};
const P_LOGS_READ = {
  devSessionId: (p) => (isSafeLogSegment(p?.devSessionId) ? null : 'devSessionId 必须是不含路径分隔符的日志会话段'),
  directoryName: (p) => {
    if (p?.directoryName === undefined) return null;
    if (typeof p.directoryName !== 'string') return 'directoryName 必须是字符串';
    return isSafeLogSegment(logSessionBaseName(p.directoryName) ?? '') ? null : 'directoryName 必须是会话日志目录名';
  },
  offsetBytes: (p) => (p?.offsetBytes === undefined || (Number.isInteger(p.offsetBytes) && p.offsetBytes >= 0)
    ? null
    : 'offsetBytes 必须是非负整数'),
  maxBytes: (p) => (p?.maxBytes === undefined
    || (Number.isInteger(p.maxBytes) && p.maxBytes > 0 && p.maxBytes <= MAX_LOG_READ_BYTES)
    ? null
    : `maxBytes 必须是 1–${MAX_LOG_READ_BYTES} 的整数`),
};
const P_LOGS_PRUNE = {
  days: (p) => (p?.days === undefined || (Number.isInteger(p.days) && Math.abs(p.days) <= 36_500)
    ? null
    : 'days 必须是 ±36500 内的整数（0 或负数表示不自动删）'),
  maxBytes: (p) => (p?.maxBytes === undefined || (Number.isInteger(p.maxBytes) && p.maxBytes >= 0)
    ? null
    : 'maxBytes 必须是非负整数（0 表示本次不做容量淘汰）'),
  dryRun: (p) => optionalBoolean(p?.dryRun, 'dryRun'),
  // §4.4 E（v4-D 写死）：缺省 / null / 空串 / 纯空白都算"没给"——落 `uncategorized`，
  // 不是参数错。它与上面 `optionalProjectKey` 只差"空串算不算没给"这一条，所以各写各的判据。
  projectKey: (p) => (
    p?.projectKey === undefined || p?.projectKey === null || typeof p.projectKey === 'string'
      ? null
      : 'projectKey 必须是非空字符串'
  ),
};
const P_LOGS_SETTINGS = {};
const P_SSH_ARCHIVE_GET = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
};
const P_SSH_ARCHIVE_NOW = {
  devSessionId: (p) => sessionIdProblem(p?.devSessionId),
};

/**
 * 登记表本体，按 §4.4 的六族分开，族内顺序与 `ACTION_NAMES` 一族里的顺序一致。
 *
 * 名字按下标与 `ACTION_NAMES.<族>` 对齐——动作名一个字都不写在这里（G4）。
 * 每行三个字段：`P`（冻结参数表）、`needsObject`（参数必须是对象）、`run`（处理器；
 * `null` 表示尚未接线，回 `host/internal`，不假装成功）。
 */
const ROWS_HOST = [
  { P: P_HOST_STATUS, needsObject: true, run: runHostStatus },
  { P: P_HOST_SHUTDOWN, needsObject: true, run: runHostShutdown },
  { P: P_HOST_WINDOW_SHOW, needsObject: true, run: runHostWindowShow },
];

const ROWS_SESSIONS = [
  { P: P_SESSIONS_LIST, needsObject: true, run: runSessionsList },
  { P: P_SESSIONS_GET, needsObject: true, run: runSessionsGet },
  { P: P_SESSIONS_ACTIVATE, needsObject: true, run: runSessionsActivate },
  { P: P_SESSIONS_RENAME, needsObject: true, run: runSessionsRename },
  { P: P_SESSIONS_CLOSE, needsObject: true, run: runSessionsClose },
  { P: P_SESSIONS_RETRY, needsObject: true, run: runSessionsRetry },
];

const ROWS_SERIAL = [
  { P: P_SERIAL_OPEN, needsObject: true, run: runSerialOpen },
  { P: P_SERIAL_WRITE, needsObject: true, run: runSerialWrite },
  { P: P_SERIAL_READ, needsObject: true, run: runSerialRead },
  { P: P_SERIAL_SNAPSHOT, needsObject: true, run: runSerialSnapshot },
  { P: P_SERIAL_FLASH, needsObject: true, run: runSerialFlash },
  { P: P_SERIAL_WAIT, needsObject: true, run: runSerialWait },
  { P: P_SERIAL_RAW_READ, needsObject: true, run: runSerialRawRead },
];

const ROWS_SSH = [
  { P: P_SSH_OPEN, needsObject: true, run: runSshOpen },
  { P: P_SSH_WRITE, needsObject: true, run: runSshWrite },
  { P: P_SSH_EXEC, needsObject: true, run: runSshExec },
  { P: P_SSH_SNAPSHOT, needsObject: true, run: runSshSnapshot },
  { P: P_SSH_READ, needsObject: true, run: runSshRead },
  { P: P_SSH_WAIT, needsObject: true, run: runSshWait },
  { P: P_SSH_INTERRUPT, needsObject: true, run: runSshInterrupt },
  { P: P_SSH_RESIZE, needsObject: true, run: runSshResize },
];

const ROWS_LOGS = [
  { P: P_LOGS_SESSIONS, needsObject: true, run: runLogsSessions },
  { P: P_LOGS_READ, needsObject: true, run: runLogsRead },
  { P: P_LOGS_PRUNE, needsObject: true, run: runLogsPrune },
  { P: P_LOGS_SETTINGS, needsObject: true, run: runLogsSettings },
  { P: P_SSH_ARCHIVE_GET, needsObject: true, run: runSshArchiveGet },
  { P: P_SSH_ARCHIVE_NOW, needsObject: true, run: runSshArchiveNow },
];

/**
 * 能力声明提供的动作行（F7）：`P` 与 `run` 都来自 `host/drivers/` 的 `defineCapability`，
 * 本文件只负责把行挂到 `protocol.js` 的动作名上。声明缺席或名字对不上就在模块加载期
 * 抛错——不会让一个动作悄悄落到 `host/internal`。
 */
const capabilityRow = (action) => {
  const row = DRIVER_REGISTRY.actionRowFor(action);
  if (row === null) throw new TypeError(`host/actions.js: 能力声明里没有动作 ${action} 的登记行`);
  if (row.action !== action) throw new TypeError(`host/actions.js: 能力声明的动作 ${row.action} 与登记名 ${action} 不一致`);
  return row;
};

/**
 * 名字与行按族对齐：族名与 `ACTION_NAMES` 的键同名，族内按下标取。
 *
 * 一族里行数对不上就当场炸（模块加载期），不会等到线上某个动作悄悄落到隔壁的动作上。
 */
const BOUND = Object.entries({ HOST: ROWS_HOST, SESSIONS: ROWS_SESSIONS, SERIAL: ROWS_SERIAL, SSH: ROWS_SSH, LOGS: ROWS_LOGS })
  .flatMap(([family, rowsOfFamily]) => {
    const names = ACTION_NAMES[family];
    if (!Array.isArray(names) || names.length !== rowsOfFamily.length) {
      throw new TypeError(`host/actions.js 的 ${family} 族有 ${rowsOfFamily?.length} 行，protocol.js 有 ${names?.length} 个动作`);
    }
    return rowsOfFamily.map((row, index) => ({ action: names[index], ...row }));
  });

if (BOUND.length !== ACTION_LIST.length) {
  throw new TypeError(`host/actions.js 的登记表有 ${BOUND.length} 行，protocol.js 有 ${ACTION_LIST.length} 个动作`);
}

/**
 * Host 内部动作（批次 1A）：名字不在 `ACTION_LIST` 里，也不对 MCP 公开。
 *
 * 与公开动作共用分派器（令牌 → 参数 → 作用域 → 处理器 → 信封），但只有显式调用
 * `dispatchInternal()` 才可达；`dispatch()` 的登记表仍恰好是 30 个公开动作。
 */
const INTERNAL_BOUND = new Map(INTERNAL_ROWS.map((row) => [row.action, row]));

for (const action of INTERNAL_BOUND.keys()) {
  if (ACTION_LIST.includes(action)) {
    throw new TypeError(`内部动作 ${action} 不能同时出现在公开动作表里`);
  }
}
if (INTERNAL_BOUND.size !== INTERNAL_ROWS.length) {
  throw new TypeError('host/device-actions.js 的内部动作名重复');
}

/**
 * 壳专用能力（阶段 4）：F7 能力声明里 `action: null`、`entries: ['shell']` 的能力。
 *
 * 它们不是公开动作（`dispatch()` 的 30 张表不变），也不在 `dispatchInternal()` 里；
 * `host/host-server.js` 的 `/rpc` 在**解析完请求体后**按名字选择这条分派口，令牌/参数/
 * 作用域/身份/信封仍走同一个 `runRequest`。运行期授权由能力自带的
 * `requires: { humanTerminalInput: true }` 判——只有 root token + 已验证的 shell
 * 身份拿得到这项人类能力；其余身份统一 `host/unauthorized`。
 */
const SHELL_BOUND = new Map();
for (const capability of DRIVER_REGISTRY.capabilities) {
  if (capability.action !== null) continue;
  if (!Array.isArray(capability.entries) || capability.entries.length !== 1 || capability.entries[0] !== 'shell') continue;
  if (ACTION_LIST.includes(capability.name) || INTERNAL_BOUND.has(capability.name) || SHELL_BOUND.has(capability.name)) {
    throw new TypeError(`壳能力 ${capability.name} 与公开/内部动作重名`);
  }
  SHELL_BOUND.set(capability.name, Object.freeze({
    action: capability.name,
    P: capability.params.checks,
    needsObject: true,
    run: (ctx) => DRIVER_REGISTRY.invoke(capability.name, ctx),
  }));
}

/** 30 个公开动作的冻结参数表（`{ 动作名: 参数表 }`）。 */
export const ACTION_PARAMS = Object.freeze(Object.fromEntries(BOUND.map(({ action, P }) => [action, Object.freeze(P)])));

/**
 * 五工具动作面（v2.0）：五个独立 `debug.*` 动作，不并入 30 个公开动作。
 *
 * 它与壳能力一样只多一条**选路**，不是第二套授权：`host-server` 的 `/rpc` 与 `/mcp`
 * 选到这条路后仍调用同一个 `runRequest`（令牌、参数、作用域、身份、操作登记不变）。
 */
const DEBUG_BOUND = new Map(DEBUG_ROWS.map((row) => [row.action, Object.freeze(row)]));
for (const action of DEBUG_BOUND.keys()) {
  if (ACTION_LIST.includes(action) || INTERNAL_BOUND.has(action) || SHELL_BOUND.has(action)) {
    throw new TypeError(`五工具动作 ${action} 与公开/内部/壳动作重名`);
  }
}
if (DEBUG_BOUND.size !== DEBUG_ACTION_LIST.length) {
  throw new TypeError('五工具动作名重复或缺失');
}

/** Optional power module actions (4 tools): independent from the public 30 and debug 5. */
const POWER_BOUND = new Map(POWER_ROWS.map((row) => [row.action, Object.freeze(row)]));
for (const action of POWER_BOUND.keys()) {
  if (ACTION_LIST.includes(action) || INTERNAL_BOUND.has(action) || SHELL_BOUND.has(action) || DEBUG_BOUND.has(action)) {
    throw new TypeError(`power action ${action} collides with public/internal/shell/debug actions`);
  }
}
if (POWER_BOUND.size !== POWER_ACTION_LIST.length) {
  throw new TypeError('power action names are duplicated or missing');
}

/** Frozen parameter table for the optional power module actions. */
export const POWER_ACTION_PARAMS = Object.freeze(Object.fromEntries(POWER_ROWS.map(({ action, P }) => [action, P])));

/** 五工具动作的冻结参数表（仅供阅读/测试；不在 30 个公开动作表里）。 */
export const DEBUG_ACTION_PARAMS = Object.freeze(Object.fromEntries(DEBUG_ROWS.map(({ action, P }) => [action, P])));

/** item 326: optional logic analyzer action rows (four tools, not public actions). */
const LOGIC_BOUND = new Map(LOGIC_ROWS.map((row) => [row.action, Object.freeze(row)]));
for (const action of LOGIC_BOUND.keys()) {
  if (ACTION_LIST.includes(action) || INTERNAL_BOUND.has(action) || SHELL_BOUND.has(action) || DEBUG_BOUND.has(action) || POWER_BOUND.has(action)) {
    throw new TypeError(`logic action ${action} conflicts with another action row`);
  }
}
if (LOGIC_BOUND.size !== LOGIC_ACTION_LIST.length) {
  throw new TypeError('logic action rows are duplicated or incomplete');
}

/**
 * 自动更新租约期间必须拒绝/延后的新硬件操作：串口打开/写/配置、烧录、重试、
 * 人工调试接管以及五工具调试验证/控制/采集。只读状态查询与关闭旧会话保持可用。
 */
const UPDATE_BLOCKED_ACTIONS = new Set([
  // 写控制、烧录、读取/等待采集、SSH 输入/会话与调试接管/五工具在安装与回滚期间统一延后。
  ...ACTION_NAMES.SERIAL,
  ...ACTION_NAMES.SSH,
  'bench.bind', 'bench.unbind', 'bench.identify',
  ACTION_NAMES.SESSIONS[5],
  SHELL_CAPABILITY_NAMES.SERIAL_CONFIGURE,
  DEBUG_TAKEOVER_ACTION,
  ...DEBUG_ROWS.map((row) => row.action),
  LOGIC_TOOL_ACTIONS.logic_session,
  LOGIC_TOOL_ACTIONS.logic_capture,
  ...POWER_ROWS.map((row) => row.action),
]);

/** Fail-safe stop stays executable during an update/rollback lease (logic stop / power stop_output). */
export function isUpdateBlockedAction(action, params) {
  if (!UPDATE_BLOCKED_ACTIONS.has(action)) return false;
  if (action === LOGIC_TOOL_ACTIONS.logic_capture && params?.action === 'stop') return false;
  if (action === POWER_CONTROL_ACTION && params?.action === 'stop_output') return false;
  return true;
}

const LEGACY_POLLS = new Set([
  ACTION_NAMES.SERIAL[2], ACTION_NAMES.SERIAL[3], ACTION_NAMES.SERIAL[5], ACTION_NAMES.SERIAL[6],
  ACTION_NAMES.SSH[3], ACTION_NAMES.SSH[4], ACTION_NAMES.SSH[5],
  POWER_READ_ACTION, POWER_EVENTS_ACTION, DEBUG_TOOL_ACTIONS.debug_inspect,
]);

async function auditLegacyControl(ctx, result) {
  try {
    const project = auditProjectOf(ctx, operationDevSessionIdOf(ctx.params));
    if (project === null) return;
    await ctx.services.audit?.recordBestEffort?.({
      client: auditClient(ctx), project, action: 'bench.legacy',
      sessionType: 'bench', sessionId: ctx.action, outcome: result.ok ? 'succeeded' : 'failed',
      ...(result.ok ? {} : { code: result.error?.code ?? INTERNAL }),
      details: { event: ctx.action },
    });
  } catch { /* A failed diagnostic write cannot change the operation outcome. */ }
}

/**
 * 处理器名册：登记表的 `run:` 与实现之间只这一层。
 *
 * 键是名字（动作名只能来自 `protocol.js`，不在这里出现），值就是下面各 `function run*` 的声明。
 */
const HANDLER_NAMES = Object.freeze({
  runHostShutdown,
  runHostWindowShow,
  runSessionsActivate,
  runSessionsRename,
  runSessionsClose,
  runSessionsRetry,
  runSerialOpen,
  runSerialWrite,
  runSerialRead,
  runSerialSnapshot,
  runSerialFlash,
  runSerialWait,
  runSerialRawRead,
  runSshOpen,
  runSshWrite,
  runSshExec,
  runSshSnapshot,
  runSshRead,
  runSshWait,
  runSshInterrupt,
  runSshResize,
  runLogsRead,
  runLogsPrune,
  runSshArchiveGet,
  runSshArchiveNow,
});


/* ─────────────────────────── 处理器实现（M2–M10） ─────────────────────────── */

/**
 * 动作处理里**不写**内联前缀判断：判族只经 `serviceErrorCode()` / `sshCode()`，
 * 两者都用 `host/operation-result.js` 的族表（现有架构守卫拦内联前缀）。
 */

/** `host.shutdown`：动作面只是 S2 的入口，关闭流程仍由组合根注入的 `shutdown` 跑（U5）。 */
function runHostShutdown(ctx) {
  // F1：人机守卫只认验证后的能力（root + shell），不认 body.client.kind。
  if (ctx.capabilities?.shutdownHost !== true) return failure('host/human-only', '只有人能关闭主机');
  const shutdown = ctx.bindings.shutdown;
  // 没装配关闭流程 = 主机内部问题（不是"关机中"，也不是参数错）：如实报 host/internal。
  if (typeof shutdown !== 'function') return failure(INTERNAL, '主机的关闭流程尚未装配');
  return shutdown({
    identity: ctx.identity,
    capability: ctx.capabilities,
    client: ctx.client,
    reason: ctx.params.reason,
  });
}

/** `host.window.show`：只登记"该起一个壳"，真正 spawn 由组合根注入（30s 去抖在那边，§4.4 A）。 */
async function runHostWindowShow(ctx) {
  const show = ctx.bindings.show;
  if (typeof show !== 'function') return failure(INTERNAL, '当前主机不能拉起壳（--shell=never）');
  const shown = await show();
  // 组合根给失败信封（拉起失败 → `host/shell-failed`，§4.4 A）时原样交回，不冒充成功。
  if (shown !== null && typeof shown === 'object' && shown.ok === false) return shown;
  return ok({
    open: shown?.open === true,
    spawned: shown?.spawned === true,
    attached: shown?.attached === true,
  });
}

/**
 * `sessions.activate`（§4.4 B）：单机唯一 active，后到者覆盖；必须显式给出真实 `devSessionId`，
 * 禁止 `null` 清指针或按活动指针回退选目标（D9 / P1）。
 *
 * **依赖（评审与 U10 补查）**：`SerialLogService` / 两个会话对象上都没有 `activate`/`deactivate`，
 * 投影里的 `active` 恒为 `false`。活动会话是"主机的选择"，不是会话的固有属性，所以由组合根在
 * **会话服务对象**上挂一个 `activeSessions` 小对象（`app/services.mjs` 装配）：按项目键记住
 * 当前活动会话 id。动作层只调用它，**自己不存任何状态**。
 */
function runSessionsActivate(ctx) {
  const service = ctx.services.sessions;
  const active = service?.activeSessions;
  if (typeof active?.select !== 'function') return failure('session/list-failed', '会话服务不可用');
  const target = ctx.params.devSessionId;
  if (sessionTypeOf(ctx.services, target, ctx.scope) === null) return notFound(target);
  const previous = active.current(ctx.scope) ?? null;
  // 幂等（§4.4 B）：同值重复调用无副作用——不清未读、不发事件、不动表。
  if (previous === target) return ok({ activeSessionId: target, unreadCleared: [] });
  // 清未读的对象是**被顶掉的**那条（`unreadCleared` 与 E12 同名同义）。
  // 那一条可能已经关掉（id 还在活动表里但注册表里没有）：这时没有可清的对象，
  // 它绝不能变成 `session/not-found`——激活的是 target，不是 previous。
  const unreadCleared = sessionTypeOf(ctx.services, previous, ctx.scope) === null ? [] : clearUnreadOf(sessionOf(ctx.services, previous, ctx.scope, sessionTypeOf(ctx.services, previous, ctx.scope)));
  active.select(ctx.scope, target);
  emitEvent(ctx, 'session.active', { activeSessionId: target, unreadCleared: [...unreadCleared] });
  return ok({ activeSessionId: target, unreadCleared: [...unreadCleared] });
}

/**
 * 发一条事件：`bindings.events` 是组合根注入的 `HostEvents`（`app/main.mjs` 已 new 好）。
 *
 * 分工是硬要求（§4.5「事件与动作同源」）：**状态迁移全部由服务发**——T1/T2/T3/T9 在
 * `SerialLogService.open`/`retry` 的迁移点，T4/T8/T8b 在 `#beginClosing`，T10 在移除注册表处，
 * T11/T11b 在关闭失败分支，E11 在 `renameSession` 的 `registry.setName`。**动作层一条迁移都不发。**
 *
 * 这里只剩 E12 `session.active`：活动会话是**主机的选择**（组合根装配的 `activeSessions` 表），
 * 服务上根本没有这个概念，也没有对应的"迁移"可言，所以它归动作层。
 *
 * 事件是"通知"，不是结果：总线缺席或不认这个帧就让动作照常返回——把一次成功的关闭
 * 变成 500，比漏一条事件更糟。
 */
function emitEvent(ctx, type, data) {
  const events = ctx.bindings.events;
  if (events === null || typeof events?.publish !== 'function') return null;
  try {
    return events.publish(type, data);
  } catch {
    return null;
  }
}

/**
 * 清掉一个会话的未读标记。会话对象没有 `clearUnread` 时**什么都不做**（未读由 U13 接），
 * 不假装清过、也不抛。
 */
function clearUnreadOf(session) {
  if (typeof session?.clearUnread !== 'function') return [];
  return session.clearUnread();
}

/**
 * `sessions.rename`（§4.4 B）：`trim` 后 1–40、去控制字符、允许重名、**空串/纯空白拒绝**
 * （与"打开时空串=缺省"不同）；只写 `name`——`agent`/`project` 不动。
 *
 * **E11 由服务发**（§4.5 同源）：真实迁移点是 `registry.setName`，服务在 `renameSession` 里
 * 判"名字真的变了"并 publish。这里只把结论翻译成动作结果，**不造事件**。
 *
 * S9（`closing` 中禁止改名）同样判在服务里：读口与服务共用同一份 `closingFor`，
 * 动作层之前比较投影状态的写法在服务没有 `closingFor` 时是死判据。
 */
function runSessionsRename(ctx) {
  const { devSessionId: sessionId, name } = ctx.params;
  const service = ctx.services.sessions;
  if (service === null || typeof service?.renameSession !== 'function') {
    return failure('session/list-failed', '会话服务不可用');
  }
  const cleaned = cleanName(name);
  if (cleaned === null) return validationFailure('name：改名后的名字必须是 1–40 个字符');
  const projection = sessionProjection(ctx.services, sessionId, ctx.scope);
  if (projection === null) return notFound(sessionId);
  const changed = service.renameSession(sessionId, cleaned, { scope: ctx.scope });
  const session = sessionProjection(ctx.services, sessionId, ctx.scope);
  if (session === null) return notFound(sessionId);
  // 服务拒绝的两条原因要分开报：关闭中是 S9（validation），同名重复是幂等成功。
  if (changed === false && session.name !== cleaned) {
    if (session.state === 'closing' || sessionStateOf(ctx.services, sessionId, ctx.scope) === 'closing') {
      return validationFailure('name：会话正在关闭，不能改名');
    }
    return validationFailure('name：改名失败');
  }
  return ok({ session });
}

/** 投影里的公开状态（`closing` 也在这条路上，读口与服务同一份事实）。 */
function sessionStateOf(services, sessionId, scope) {
  return sessionProjection(services, sessionId, scope)?.state ?? null;
}

/**
 * PR-1b：跨传输设备级接管冲突面查询（只阻断 Agent 侧写/控制，不阻断只读观测与验证后人类壳输入）。
 * 冲突面由 debugTools 统一维护，按项目/设备/会话/代次及物理身份键匹配，跨项目严格脱敏。
 */
function sessionTakeoverTarget(ctx, sessionId, extra = {}) {
  const service = ctx?.services?.sessions;
  const identity = typeof sessionId === 'string' && sessionId !== ''
    && typeof service?.sessionDeviceIdentity === 'function'
    ? service.sessionDeviceIdentity(sessionId, { scope: ctx.scope })
    : null;
  const projection = typeof sessionId === 'string' && sessionId !== ''
    ? sessionProjection(ctx.services, sessionId, ctx.scope)
    : null;
  const binding = typeof sessionId === 'string' && sessionId !== ''
    && typeof service?.operationBindingOf === 'function'
    ? service.operationBindingOf(sessionId, { scope: ctx.scope })
    : null;
  const session = identity === null && typeof sessionId === 'string' && sessionId !== ''
    ? resolveSession(ctx, sessionId)
    : null;
  const info = typeof session?.getInfo === 'function' ? session.getInfo() : null;
  return {
    scope: ctx.scope,
    projectKey: ctx.scope?.level === 'project' ? ctx.scope.projectKey : (extra.projectKey ?? projection?.projectKey ?? null),
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId, devSessionId: sessionId } : {}),
    workspaceDevSessionId: extra.workspaceDevSessionId ?? identity?.workspaceDevSessionId ?? projection?.workspaceDevSessionId ?? null,
    targetDeviceId: extra.targetDeviceId ?? identity?.targetDeviceId ?? binding?.targetDeviceId ?? projection?.targetDeviceId ?? null,
    path: extra.path ?? identity?.path ?? projection?.path ?? info?.path ?? null,
    stableId: extra.stableId ?? identity?.stableId ?? projection?.stableId ?? info?.stableId ?? null,
    physicalKeys: identity?.physicalKeys ?? extra.physicalKeys ?? [],
  };
}

const TAKEOVER_CONFLICT_ERROR = Symbol('takeover-conflict');
// Shared with serial-transport.js / serial-session.js: real driver write-completion evidence.
const SERIAL_WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');

function findAgentTakeoverConflict(ctx, target) {
  if (ctx?.capabilities?.humanTerminalInput === true) return null;
  const debugTools = ctx?.services?.debugTools;
  if (debugTools === null || typeof debugTools?.findTakeoverConflict !== 'function') return null;
  return debugTools.findTakeoverConflict(target);
}

/**
 * PR-1b P1：为异步排队/仲裁/目录枚举之后的最终提交点生成同步复核守卫。
 * 仅在非人类壳身份且装配了 debugTools 时返回闭包；复核命中时抛出携带冲突摘要的
 * `device/busy` 错误，交由动作处理器统一记 blocked 审计并返回结构化拒绝信封。
 */
function makeTakeoverSubmitGuard(ctx, targetFactory) {
  if (ctx?.capabilities?.humanTerminalInput === true) return null;
  const debugTools = ctx?.services?.debugTools;
  if (debugTools === null || typeof debugTools?.findTakeoverConflict !== 'function') return null;
  return (dynamicTarget = null) => {
    const target = typeof targetFactory === 'function' ? targetFactory(dynamicTarget) : targetFactory;
    const conflict = findAgentTakeoverConflict(ctx, target);
    if (conflict === null) return;
    const error = new Error('物理设备正处于人工调试接管状态，Agent 写入/控制请求已拒绝');
    error.code = 'device/busy';
    error.details = { ...conflict.details, action: ctx.action };
    error[TAKEOVER_CONFLICT_ERROR] = conflict;
    throw error;
  };
}

/**
 * item 253：在设备操作（串口/SSH 写入、烧录等）被动作层接受后登记到 Host 只读台账，
 * 返回幂等销账函数；操作 Promise 落定（成功或失败）即结算。不取消、不改变既有提交语义。
 * 未装配 debugTools 台账时返回 null（观测侧按证据缺失报 unknown，不冒充静稳）。
 */
function beginAcceptedOperation(ctx, target, meta = {}) {
  const debugTools = ctx?.services?.debugTools;
  if (debugTools === null || debugTools === undefined) return null;
  const noteGap = (reason) => {
    try {
      debugTools.noteAcceptedOperationGap?.(target ?? null, reason);
    } catch {
      // 缺口登记本身不可用时无法再做更多；后续观测至少不会拿到伪造的已结算证据。
    }
  };
  if (typeof debugTools.trackAcceptedOperation !== 'function') {
    noteGap('accepted-operation-ledger-unavailable');
    return null;
  }
  try {
    const operation = debugTools.trackAcceptedOperation(target, {
      action: ctx?.action ?? meta.action ?? null,
      kind: meta.kind ?? ctx?.action ?? 'operation',
      sessionId: meta.sessionId ?? target?.sessionId ?? null,
      ...meta.startedAt === undefined ? {} : { startedAt: meta.startedAt },
    });
    if (operation !== null && typeof operation === 'object') return operation;
    // 服务返回 null（记账未完成/目标无法定位）时也必须留下缺口，不能当作无操作。
    noteGap('accepted-operation-ledger-unrecorded');
    return null;
  } catch {
    noteGap('accepted-operation-ledger-write-failed');
    return null;
  }
}

async function rejectOnTakeoverConflict(ctx, conflict, { sessionId = null, sessionType = 'serial', extra = {} } = {}) {
  if (conflict === null || conflict === undefined) return null;
  const audit = ctx?.services?.audit;
  if (audit !== null && typeof audit?.recordBestEffort === 'function') {
    const project = auditProjectOf(ctx, sessionId);
    await audit.recordBestEffort({
      client: auditClient(ctx),
      sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : ctx.action,
      sessionType,
      ...(project === null ? {} : { project }),
      action: ctx.action,
      outcome: 'blocked',
      code: 'device/busy',
      details: {
        reason: 'session-taken-over',
        conflictScope: 'device',
        ...(conflict.crossProject ? { crossProject: true } : {
          ...(typeof conflict.deviceId === 'string' ? { deviceId: conflict.deviceId } : {}),
          ...(typeof conflict.sessionId === 'string' ? { takeoverSessionId: conflict.sessionId } : {}),
          ...(Number.isInteger(conflict.generation) ? { generation: conflict.generation } : {}),
        }),
      },
    });
  }
  return failure(
    'device/busy',
    '物理设备正处于人工调试接管状态，Agent 写入/控制请求已拒绝',
    {
      ...extra,
      details: {
        ...conflict.details,
        action: ctx.action,
      },
    },
  );
}

/**
 * `sessions.close`（§4.4 B"单飞"）：状态迁移与单飞都在服务里（§4.1 通则 2）。
 *
 * **动作层不发任何事件**（§4.5「事件与动作同源」）：T4/T8/T8b 的 `session.closing` 在
 * `SerialLogService#beginClosing`（受理即置 `closingFor`）、T10 的 `session.closed` 在移除
 * 注册表处、T11/T11b 在失败回滚分支——全都在服务自己的迁移点。
 * 并发的第二次由服务的 `#once` 加入在飞那次，共用结果。
 */
async function runSessionsClose(ctx) {
  const { devSessionId: sessionId } = ctx.params;
  const service = ctx.services.sessions;
  if (service === null || typeof service?.close !== 'function') {
    return failure('session/close-failed', '会话服务不可用');
  }
  const projection = sessionProjection(ctx.services, sessionId, ctx.scope);
  if (projection === null) {
    // 公开关闭通路也负责补记：会话/硬件已关闭但持久封轮落盘失败时，注册表里已没有投影；
    // 服务按原可信项目、会话、轮次与连接代次定位待办并复核本次令牌作用域，只幂等补封轮。
    // 跨项目与不存在都返回同一个 session/not-found，不泄露待办存在性。
    try {
      const recovered = await service.close(sessionId, {
        scope: ctx.scope,
        actor: ctx.identity?.actor,
        agent: clientAgent(ctx),
        kind: ctx.identity?.kind,
      });
      if (recovered === true) return ok({ sessionId, closed: true });
      return notFound(sessionId);
    } catch (error) {
      return serviceFailure(error, 'session/close-failed', ERROR_CODE_FAMILIES.session);
    }
  }
  // G4：debug Channel 的生命周期由 debug 业务服务统一收尾（断点/trace 清理 + 台账摘除）；
  // 公开 sessions.close 明确拒绝并引导专用 close，绝不直接关 DebugSession 留 busy 脏状态。
  if (projection.sessionType === 'debug') {
    return failure('session/validation-failed', '调试会话请使用 debug_session action=close 关闭', {
      details: { reason: 'debug-close-use-debug-session', sessionType: 'debug' },
    });
  }
  // I7–I10：`closed` 是终态，对它发起关闭的契约答案是 `session/not-found`。
  // 但注册表里确实可能留着一条投影为 `closed` 的会话（端口被驱动关掉后要等用户关一次
  // 才走 T10）。只回 not-found 不删条目，下一帧 `sessions.list` 又会把它画回来，所以先让
  // 服务真的收尾（移除条目 + 关日志 writer），再按 not-found 作答——不是把行藏起来。
  if (projection.state === 'closed') {
    try {
      await service.close(sessionId, {
        scope: ctx.scope,
        actor: ctx.identity?.actor,
        agent: clientAgent(ctx),
        kind: ctx.identity?.kind,
      });
    } catch {
      // 收尾失败仍按契约答 not-found；失败原因由服务自己记账，条目留给下一次关闭再收。
    }
    return notFound(sessionId);
  }
  // I10 / I1–I3：表里没有这条边就是非法状态，如实拒掉（`closing` 自环不算新迁移）。
  const verdict = checkTransition(projection.state, closingState(projection.state));
  if (verdict.ok === false) {
    return validationFailure(`sessions.close 不能从 ${projection.state} 状态受理`);
  }
  const takeoverConflict = findAgentTakeoverConflict(ctx, sessionTakeoverTarget(ctx, sessionId));
  if (takeoverConflict !== null) {
    return rejectOnTakeoverConflict(ctx, takeoverConflict, {
      sessionId,
      sessionType: projection.sessionType === 'ssh' ? 'ssh' : 'serial',
    });
  }
  try {
    const closed = await service.close(sessionId, {
      scope: ctx.scope,
      actor: ctx.identity?.actor,
      agent: clientAgent(ctx),
      kind: ctx.identity?.kind,
    });
    // 服务里的 `closingFor` 可能在排队期间被另一条写动作拿走了：那时它回 false。
    if (closed === false) return notFound(sessionId);
    return ok({ sessionId, closed: true });
  } catch (error) {
    // T11 / T11b 的事件已由服务发过；码、中文可读文案与 details.cause 都走共享包装（与
    // serial.write 等动作同一份），CLI 出口才拿得到和其它面一致的那句话。
    return serviceFailure(error, 'session/close-failed', ERROR_CODE_FAMILIES.session);
  }
}

/**
 * `sessions.retry`（§4.4 B）：只对 `error` 态有效；T9 是**就地重开**（同一 id、同一缓冲、
 * 同一名字），由服务的 `retry()` 在真实迁移点发 `session.opening` / `session.opened`。
 *
 * 之前这里是"关掉旧会话 + 按端点新开一条"：换了 id、换了兜底名、缓冲清空，事件流里还会
 * 出现 `opening→closed` 这条非法边（I1）。契约的 T9 不是这个意思，已改。
 */
async function runSessionsRetry(ctx) {
  const { devSessionId: sessionId } = ctx.params;
  const service = ctx.services.sessions;
  const projection = sessionProjection(ctx.services, sessionId, ctx.scope);
  if (projection === null) return notFound(sessionId);
  if (typeof service?.retry !== 'function') {
    return failure('session/open-failed', '会话服务不可用');
  }
  // I4/I6：只接受 `error` 起点（边表里 `opening→opening` 是自环，单靠边表会放过）。
  const verdict = checkTransition(projection.state, 'opening');
  if (projection.state !== 'error' || verdict.ok === false) {
    return validationFailure(`sessions.retry 只对 error 态的会话有效（当前 ${projection.state}）`);
  }
  const takeoverConflict = findAgentTakeoverConflict(ctx, sessionTakeoverTarget(ctx, sessionId));
  if (takeoverConflict !== null) {
    return rejectOnTakeoverConflict(ctx, takeoverConflict, {
      sessionId,
      sessionType: projection.sessionType === 'ssh' ? 'ssh' : 'serial',
    });
  }
  const beforeSubmit = makeTakeoverSubmitGuard(ctx, (resolved) => sessionTakeoverTarget(ctx, sessionId, {
    ...(resolved?.path ? { path: resolved.path } : {}),
    ...(resolved?.stableId ? { stableId: resolved.stableId } : {}),
  }));
  try {
    const reopened = await service.retry(sessionId, {
      scope: ctx.scope,
      ...beforeSubmit === null ? {} : { beforeSubmit },
    });
    if (reopened === null) {
      // 服务判定不可重试（并发中状态变了）：与边表同义的参数错。
      return validationFailure('sessions.retry 只对 error 态的会话有效');
    }
    return ok({ session: openedSession(ctx, reopened) });
  } catch (error) {
    if (error?.[TAKEOVER_CONFLICT_ERROR] !== undefined) {
      return rejectOnTakeoverConflict(ctx, error[TAKEOVER_CONFLICT_ERROR], {
        sessionId,
        sessionType: projection.sessionType === 'ssh' ? 'ssh' : 'serial',
      });
    }
    return serviceFailure(error, 'session/open-failed');
  }
}
/**
 * `serial.open`（§4.4 C）：打开词汇表走 `parseSerialOpenOptions`，动作层只多可选 `name`。
 *
 * **不幂等**（§4.1 通则 3）：同一物理端口第二次打开必然是 `port/busy`，这里不做去重——
 * 去重会把"物理上已经占用"这件事藏起来。
 *
 * `name` 由动作层交下去后就地交给服务：**过校验的原串**（服务自己 `trim`/去控制字符/
 * 空串回落到兜底名，§3.5）。空串与纯空白在这里是合法输入，表示"没给名字"。
 *
 * `project` / `agent` **不是参数**（K3）：它们来自令牌记录，`params` 里给了也进不了
 * `service.open`——传了按"提示忽略"处理，不产生任何授权。
 */
async function runSerialOpen(ctx) {
  const parsed = parseSerialOpenOptions(ctx.params);
  if (!parsed.ok) return validationFailure(parsed.message);
  const service = ctx.services.sessions;
  if (service === null || typeof service?.open !== 'function') {
    return failure('session/open-failed', 'No serial session service is available');
  }
  // D9：项目级令牌永远以自己的项目为准（K3）；全局/非 MCP 入口也必须显式给出真实项目键，
  // 缺省/空白/uncategorized 在进入服务前就报参数校验失败，绝不落兼容桶。
  let effectiveProjectKey;
  try {
    effectiveProjectKey = ctx.scope.level === 'project'
      ? ctx.scope.projectKey
      : resolveProjectKey(ctx.params.projectKey);
  } catch (error) {
    return validationFailure(operationErrorMessage(error));
  }
  let openConflict = findAgentTakeoverConflict(ctx, {
    scope: ctx.scope,
    projectKey: effectiveProjectKey,
    path: parsed.options.path ?? null,
    stableId: parsed.options.stableId ?? null,
    targetDeviceId: ctx.params.targetDeviceId ?? null,
    workspaceDevSessionId: ctx.params.workspaceDevSessionId ?? null,
  });
  if (openConflict === null
    && ctx.capabilities?.humanTerminalInput !== true
    && typeof ctx.services?.debugTools?.hasActiveTakeover === 'function'
    && ctx.services.debugTools.hasActiveTakeover() === true
    && typeof parsed.options.path === 'string' && parsed.options.path.trim() !== ''
    && typeof ctx.services?.catalog?.list === 'function') {
    try {
      const ports = await ctx.services.catalog.list();
      const targetPath = parsed.options.path.trim().replace(/^\\\\[.?]\\/, '').toUpperCase();
      const matchedPort = Array.isArray(ports)
        ? ports.find((port) => typeof port?.path === 'string'
          && port.path.trim().replace(/^\\\\[.?]\\/, '').toUpperCase() === targetPath) ?? null
        : null;
      if (matchedPort !== null) {
        openConflict = findAgentTakeoverConflict(ctx, {
          scope: ctx.scope,
          projectKey: effectiveProjectKey,
          path: parsed.options.path,
          stableId: parsed.options.stableId ?? null,
          targetDeviceId: ctx.params.targetDeviceId ?? null,
          workspaceDevSessionId: ctx.params.workspaceDevSessionId ?? null,
          catalogIdentity: matchedPort,
        });
      }
    } catch {
      // 仅用于补充物理身份；目录枚举异常时不阻断正常 serial.open 流程。
    }
  }
  if (openConflict !== null) {
    return rejectOnTakeoverConflict(ctx, openConflict, { sessionType: 'serial' });
  }
  const beforeSubmit = makeTakeoverSubmitGuard(ctx, (resolved) => ({
    scope: ctx.scope,
    projectKey: effectiveProjectKey,
    path: resolved?.path ?? parsed.options.path ?? null,
    stableId: resolved?.stableId ?? parsed.options.stableId ?? null,
    targetDeviceId: resolved?.targetDeviceId ?? ctx.params.targetDeviceId ?? null,
    workspaceDevSessionId: resolved?.workspaceDevSessionId ?? ctx.params.workspaceDevSessionId ?? null,
    ...(resolved?.catalogIdentity ? { catalogIdentity: resolved.catalogIdentity } : {}),
  }));
  try {
    const session = await service.open({
      ...parsed.options,
      channel: channelOf(ctx.identity.kind),
      // K3：project / agent 来自令牌记录，不从 params 取。
      projectKey: effectiveProjectKey,
      ...clientAgent(ctx) === null ? {} : { agent: clientAgent(ctx) },
      ...ctx.params.name === undefined ? {} : { name: ctx.params.name },
      ...ctx.params.workspaceDevSessionId === undefined ? {} : { workspaceDevSessionId: ctx.params.workspaceDevSessionId },
      ...ctx.params.targetDeviceId === undefined ? {} : { targetDeviceId: ctx.params.targetDeviceId },
      // 明窗主题归属：可显式指定已有主题会话（service 侧校验同项目/角色）；缺省续默认会话。
      ...typeof ctx.params.topicSessionId === 'string' && ctx.params.topicSessionId.trim() !== ''
        ? { topicSessionId: ctx.params.topicSessionId.trim() }
        : {},
      // 冲突判定必须与调用方可见范围一致：否则“看不见、也关不掉”的旧会话会
      // 把新打开挡在 already-active 上（串口同一端口本来就是互斥的资源）。
      scope: ctx.scope,
      ...beforeSubmit === null ? {} : { beforeSubmit },
    });
    // T1/T2 **不在这里发**：`SerialLogService.open` 在 `session.open()` 成功之后、按同一份
    // 投影依次发 `session.opening` / `session.opened`（`#announceOpened`）。handler 补发就是
    // 第二条迁移路径——内部重连不经过 handler，那条路径会永远缺事件。
    return ok({ session: openedSession(ctx, session) });
  } catch (error) {
    if (error?.[TAKEOVER_CONFLICT_ERROR] !== undefined) {
      return rejectOnTakeoverConflict(ctx, error[TAKEOVER_CONFLICT_ERROR], { sessionType: 'serial' });
    }
    // 物理端口互斥冲突：结构化 busy，信封里只留固定 reason，不带持有者项目/会话/路径。
    if (error?.code === 'port/busy' && error?.details?.reason === 'port-busy') {
      return failure('port/busy', 'Serial port is busy', { details: { reason: 'port-busy' } });
    }
    return serviceFailure(error, 'session/open-failed');
  }
}

/** `serial.write`（§4.4 C）：数据解码只有 `decodeWriteData` 一份；同一会话写串行由服务保证。 */
async function runSerialWrite(ctx) {
  const { devSessionId: sessionId } = ctx.params;
  const service = ctx.services.sessions;
  if (service === null || typeof service?.write !== 'function') return failure('session/write-failed', '会话服务不可用');
  const writeSessionType = sessionTypeOf(ctx.services, sessionId, ctx.scope);
  if (writeSessionType === null) return notFound(sessionId);
  if (writeSessionType !== 'serial') {
    return validationFailure('serial.write 只接受串行会话');
  }
  const operationTarget = sessionTakeoverTarget(ctx, sessionId);
  const takeoverConflict = findAgentTakeoverConflict(ctx, operationTarget);
  if (takeoverConflict !== null) {
    return rejectOnTakeoverConflict(ctx, takeoverConflict, { sessionId, sessionType: 'serial' });
  }
  const takeoverSubmitGuard = makeTakeoverSubmitGuard(ctx, () => sessionTakeoverTarget(ctx, sessionId));
  let operation = null;
  const beforeSubmit = (submitContext = null) => {
    if (takeoverSubmitGuard !== null) takeoverSubmitGuard();
    const session = submitContext?.session ?? null;
    if (typeof session?.checkWriteBackpressure === 'function') session.checkWriteBackpressure();
    if (operation === null) {
      operation = beginAcceptedOperation(ctx, operationTarget, { kind: ACTION_NAMES.SERIAL[1], sessionId });
    }
  };
  try {
    // TX 来源只认验证后的调用身份/能力（root shell 才是 human）；请求体自报的
    // source/actor/client.kind 一律不参与判定，既不能把 Agent 写标成 human，也不能反向伪造。
    const source = ctx.capabilities?.humanTerminalInput === true ? 'human' : 'agent';
    const result = await service.write(sessionId, writeBytes(ctx.params), {
      scope: ctx.scope,
      source,
      beforeSubmit,
    });
    if (result === false) {
      operation?.abandon();
      return notFound(sessionId);
    }
    if (operation === null) {
      operation = beginAcceptedOperation(ctx, operationTarget, { kind: ACTION_NAMES.SERIAL[1], sessionId });
    }
    const bytesWritten = Number.isInteger(result?.bytesWritten) ? result.bytesWritten : writeBytes(ctx.params).length;
    // §6：agent 发起的串口写入成功后落一行主机级审计（数据本身不进文件）。
    await recordAgentWriteAudit(ctx, { sessionId, sessionType: 'serial' });
    if (operation !== null) {
      const completion = typeof result === 'object' && result !== null
        ? result[SERIAL_WRITE_COMPLETION]
        : undefined;
      if (completion !== undefined && completion !== null && typeof completion.then === 'function') {
        // 生产 SerialPortTransport 在驱动写回调前就返回：保持未结算，等真实回调确认。
        operation.trackCompletion(completion);
      } else {
        // 其它 transport 只有在自己的 write Promise 完成时才返回，即可信传输确认。
        operation.settle('transport-confirmed');
      }
    }
    return ok({ sessionId, bytesWritten });
  } catch (error) {
    if (error?.[TAKEOVER_CONFLICT_ERROR] !== undefined) {
      operation?.abandon();
      return rejectOnTakeoverConflict(ctx, error[TAKEOVER_CONFLICT_ERROR], { sessionId, sessionType: 'serial' });
    }
    if (error?.details?.cause === 'DriverBackpressure' && error?.details?.submitted === false) {
      operation?.abandon();
      return serviceFailure(error, 'session/write-failed');
    }
    operation?.fail(
      typeof error?.code === 'string' && error.code !== '' ? error.code : 'session/write-failed',
      'local-request',
    );
    return serviceFailure(error, 'session/write-failed');
  } finally {
    // 兜底：任何意外路径都不得把未结算操作留在 active 相位；已交接完成证据的不覆盖。
    if (operation?.isActive?.()) operation.fail('session/write-interrupted', 'local-request');
  }
}

/**
 * `serial.read`（§4.4 C）：游标是**会话内绝对行号**（从 1 起）；`dropped` 是"本次请求起点之前
 * 已被缓冲挤掉的行数"（整数，缺省即 0，不是布尔）。
 *
 * 行对象本身不带行号：绝对行号只能由会话账本的两样事实相减得出——`getStats().totalLines`
 * （开流以来累计）与快照窗口的行数。旧实现拿窗口内下标当行号，缓冲一滚动游标就整体倒退，
 * 这里改成只信账本，不在动作层另数一遍行。
 */
/** 按 UTF-8 字符边界把文本截到不超过 `maxBytes` 字节（不会切出半个多字节字符）。 */
function truncateUtf8ToBytes(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, Math.floor(maxBytes));
  // 若切点落在多字节字符的续字节上，回退到该字符的首字节之前。
  while (end > 0 && end < bytes.length && (bytes[end] & 0xC0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

const SERIAL_READ_DEFAULT_MAX_BYTES = 8192;

export async function runSerialRead(ctx) {
  const {
    devSessionId: sessionId,
    cursor,
    maxLines,
    waitMs,
    include = 'both',
    source,
    offsetBytes,
    roundId,
    eventCursor,
    eventLimit,
  } = ctx.params;
  // 默认 maxBytes 与 schema/文档统一为 8192（活跃行模式与 offsetBytes 归档模式同口径）。
  const maxBytes = ctx.params.maxBytes === undefined ? SERIAL_READ_DEFAULT_MAX_BYTES : ctx.params.maxBytes;
  if (roundId === undefined && (eventCursor !== undefined || eventLimit !== undefined)) {
    return validationFailure('eventCursor/eventLimit 只能与 roundId 一起使用');
  }
  if (roundId !== undefined) {
    if (cursor !== undefined || maxLines !== undefined || waitMs !== undefined || ctx.params.include !== undefined) {
      return validationFailure('roundId 不能与 cursor/maxLines/waitMs/include 同时使用');
    }
    if (source !== undefined) {
      return validationFailure('roundId 不能与 source 同时使用');
    }
    const service = ctx.services.sessions;
    if (service === null || typeof service?.readPersistentRoundTimeline !== 'function') {
      return failure('session/persistent-unavailable', '持久会话服务不可用');
    }
    try {
      const value = await service.readPersistentRoundTimeline(sessionId.trim(), roundId.trim(), {
        scope: ctx.scope,
        ...eventCursor === undefined ? {} : { eventCursor },
        ...eventLimit === undefined ? {} : { eventLimit },
        ...offsetBytes === undefined ? {} : { offsetBytes },
        ...ctx.params.maxBytes === undefined ? {} : { maxBytes },
      });
      if (value === null) {
        return failure('session/not-found', `没有持久会话或轮次 ${sessionId}/${roundId}`);
      }
      return ok(value);
    } catch (error) {
      return serviceFailure(error, 'session/persistent-failed');
    }
  }
  // 第三阶段：按 EvidenceRef.offsetBytes 读归档 lines.ndjson（只读归档，不碰活跃会话/传输）。
  if (offsetBytes !== undefined) {
    if (source !== undefined) {
      return validationFailure('source 不能与 offsetBytes 同时使用');
    }
    const archive = ctx.services.logs?.archive;
    if (archive === null || typeof archive?.read !== 'function') {
      return failure('session/log-archive-unavailable', '日志归档不可用');
    }
    const project = explicitProjectKeyOf(ctx);
    if (project.failure !== undefined) return project.failure;
    try {
      return ok(await archive.read({
        projectKey: project.projectKey,
        sessionId,
        offsetBytes,
        ...(maxBytes === undefined ? {} : { maxBytes }),
      }));
    } catch (error) {
      return serviceFailure(error, 'logs/read-failed');
    }
  }
  if (sessionTypeOf(ctx.services, sessionId, ctx.scope) === null) return notFound(sessionId);
  const session = resolveSession(ctx, sessionId);
  if (session === null) return notFound(sessionId);
  const startedAt = ctx.now();
  const readOnce = () => {
    const stats = typeof session.getStats === 'function' ? session.getStats() : null;
    const snapshot = typeof session.getSnapshot === 'function' ? session.getSnapshot() : null;
    const lines = Array.isArray(snapshot?.lines) ? snapshot.lines : [];
    // 窗口首行的绝对行号：`totalLines - 窗口行数 + 1`（空窗口时 = totalLines + 1）。
    // 没有账本的会话对象（测试桩）按 1 起折算，与"整个窗口就是全部历史"同义。
    const totalLines = Number.isInteger(stats?.totalLines) ? stats.totalLines : lines.length;
    const firstSeq = totalLines - lines.length + 1;
    const from = Number.isInteger(cursor) && cursor >= 1 ? cursor : 1;
    const absolute = lines.map((line, index) => {
      const text = typeof line?.text === 'string' ? line.text : String(line ?? '');
      return {
        ...(line !== null && typeof line === 'object' ? line : {}),
        text,
        seq: firstSeq + index,
      };
    });
    const info = typeof session.getInfo === 'function' ? session.getInfo() : null;
    const port = typeof info?.path === 'string'
      ? info.path
      : (typeof session.path === 'string' ? session.path : '');
    const fallbackHostTime = ctx.now();
    const visible = absolute.filter((line) => line.seq >= from);
    let matched = visible;
    if (source !== undefined) {
      matched = [];
      for (const line of visible) {
        if (lineEventOf(line, { port, fallbackHostTime }).source === source) matched.push(line);
      }
    }
    const limited = maxLines === undefined ? matched : matched.slice(0, maxLines);

    // maxBytes 是整行预算：换行计入字节；首行自身超预算时按 UTF-8 边界截断该行
    // 并标记 truncated，保证调用方拿到 1 行且游标前进（剩余内容仍在会话缓冲/归档）。
    let returned = limited;
    if (Number.isInteger(maxBytes) && maxBytes > 0 && limited.length > 0) {
      if (Buffer.byteLength(limited[0].text, 'utf8') > maxBytes) {
        returned = [{
          ...limited[0],
          text: truncateUtf8ToBytes(limited[0].text, maxBytes),
          truncated: true,
        }];
      } else {
        let used = 0;
        let count = 0;
        for (const line of limited) {
          const cost = Buffer.byteLength(line.text, 'utf8') + (count > 0 ? 1 : 0);
          if (used + cost > maxBytes) break;
          used += cost;
          count += 1;
        }
        returned = limited.slice(0, count);
      }
    }

    const events = returned.map((line) => lineEventOf(line, { port, fallbackHostTime }));
    return {
      text: returned.map((line) => line.text).join('\n'),
      // 无匹配时推进到本次已扫描的末尾，避免 source 过滤下在同一批旧行上打转。
      nextCursor: returned.length === 0
        ? Math.max(from, totalLines + 1)
        : returned[returned.length - 1].seq + 1,
      lineCount: returned.length,
      totalLines,
      // 请求起点落在窗口之前的行数：被挤掉的那段如实报数，起点在窗口内就是 0。
      dropped: Math.max(0, firstSeq - from),
      events,
      // §4.4：raw 摘要与文本行同一条响应给；不可用时只有 available/reason。
      raw: typeof session.getRawStatus === 'function'
        ? session.getRawStatus()
        : { available: false, reason: 'disabled' },
    };
  };

  let value = readOnce();
  // `waitMs`：只等到有新行，或者到点返回当前结果（到点不是错，`session/aborted` 留给"等的时候被关"）。
  if (Number.isInteger(waitMs) && waitMs > 0 && value.lineCount === 0) {
    const deadline = startedAt + waitMs;
    while (ctx.now() < deadline) {
      // F2：`serial.read` 的等待也是可取消的等待；不把"调用方已取消"拖到 waitMs 到点。
      if (ctx.signal?.aborted === true) {
        return cancelledResult({ operationId: ctx.operationId, reason: OPERATION_CANCEL_REASONS.CALLER });
      }
      if (typeof session.getState === 'function' && ['disconnected', 'error'].includes(session.getState())) {
        return failure('session/aborted', `会话 ${sessionId} 在等待期间结束了`);
      }
      await new Promise((resolve) => { const timer = setTimeout(resolve, 25); timer.unref?.(); });
      value = readOnce();
      if (value.lineCount > 0) break;
    }
  }
  // `include` 只在出口裁剪：等待循环仍按完整结果推进，缺省 both 与旧回包逐字节相同。
  // `events` 去掉顶层 text（events[].text 仍有每一行），`text` 去掉 events。
  if (include === 'text') delete value.events;
  else if (include === 'events') delete value.text;
  return ok(value);
}

/** `serial.snapshot`（§4.4 C）：行对象原样透传，只按 `maxLines` 截尾；不另立 `source`/`kind` 口径。 */
function runSerialSnapshot(ctx) {
  const { devSessionId: sessionId, maxLines } = ctx.params;
  if (sessionTypeOf(ctx.services, sessionId, ctx.scope) === null) return notFound(sessionId);
  const session = resolveSession(ctx, sessionId);
  const snapshot = session?.getSnapshot?.() ?? null;
  const lines = Array.isArray(snapshot?.lines) ? snapshot.lines : [];
  const selected = Number.isInteger(maxLines) && maxLines > 0 ? lines.slice(-maxLines) : lines;
  return ok({ lines: selected, stats: sessionStats(session) ?? {} });
}

/** G4：危险烧录动作的显式授权影响要求（RFC §3.4：flash/erase/reset 必须显式授权）。 */
const FLASH_DESTRUCTIVE_ACTIONS = Object.freeze(new Set(['flash', 'erase', 'reset']));
const FLASH_GRANT_IMPACTS = Object.freeze({ flash: ['write'], erase: ['write'], reset: ['reset'] });

/** 哪些请求属于高影响操作（审计不可持久化时必须在执行前拒绝）。 */
function highImpactActionOf(action, params) {
  if (action === ACTION_NAMES.SERIAL[4]) {
    if (params !== null && typeof params === 'object') {
      if (FLASH_DESTRUCTIVE_ACTIONS.has(params.action) || params.resetAfter === 'hard') return action;
    }
    return null;
  }
  if (action === 'debug.control') return action;
  if (action === 'debug.session') {
    return ['open', 'launch', 'attach', 'close'].includes(params?.action) ? action : null;
  }
  if (action === 'debug.experiment') return params?.action === 'plan' ? null : action;
  if (action === POWER_CONTROL_ACTION) {
    return params?.action === 'start' || params?.action === 'set_voltage' ? action : null;
  }
  return null;
}

/** 审计可持久化探针：高影响操作前确认 HostAuditLog 能读能写；真实存储缺席在单测替身里不拦。
 * 无审计替身时同步返回 true，避免无谓的微任务让并发请求越过同步入口守卫。 */
function ensureAuditWritable(services) {
  const audit = services?.audit;
  if (audit === null || audit === undefined) return true;
  if (typeof audit.ensureWritable !== 'function') return true;
  try {
    // 只接受严格为 true 的 await 结果；false / undefined / 异常一律视为不可写。
    return Promise.resolve(audit.ensureWritable()).then((value) => value === true, () => false);
  } catch {
    return false;
  }
}

/**
 * 零人工审批的 Host 自动判定（flash/erase/reset 与五工具动作共用同一判据）：
 *
 * 可信输入只有：令牌绑定的项目作用域、已验证主体（clientRecord/clientId）、
 * 真实会话目标绑定（targetDeviceId）、动作影响、有效期与内存撤销记录。
 * 不读环境变量 / grant 文件 / 人工审批台账，不读请求体自报 grantRef 或批准字段。
 *
 * @returns {{ ok: true, grant: object, impacts: string[] } | { ok: false, reason: string, action: any, impacts?: string[], bound?: boolean }}
 */
export function authorizeHostAction(ctx, { action, impacts, deviceId, aliases = [], contextAction = null }) {
  const scope = ctx?.scope;
  if (scope?.level !== 'project' || typeof scope.projectKey !== 'string' || scope.projectKey === '') {
    return { ok: false, reason: 'token-scope-required', action, bound: false };
  }
  // 活体核验：每次实际判定都从可信注册表现取令牌生命周期，撤销立即生效。
  let live = null;
  if (typeof ctx.liveAuthorize === 'function') {
    live = ctx.liveAuthorize();
    if (live === null || live.scope?.level !== 'project' || live.scope.projectKey !== scope.projectKey) {
      return { ok: false, reason: 'authorization-revoked', action, bound: true };
    }
  }
  if (typeof deviceId !== 'string' || deviceId === '') {
    return { ok: false, reason: 'binding-unavailable', action, bound: false };
  }
  const authorizer = ctx.controlAuthorizer ?? ctx.controlPolicy?.authorizer;
  if (authorizer === null || authorizer === undefined || typeof authorizer.authorize !== 'function') {
    return { ok: false, reason: 'grant-source-unavailable', action, bound: true };
  }
  const result = authorizer.authorize({
    scope,
    record: live?.record ?? ctx.clientRecord,
    clientId: live?.clientId ?? ctx.clientId,
    deviceId,
    action,
    impacts,
    aliases,
    contextAction,
  });
  if (result.ok !== true) return { ok: false, reason: result.reason, action, impacts, bound: true };
  return { ok: true, grant: result.grant, impacts: result.impacts, bound: true };
}

/** 活体鉴权回调的内部传递键（不进入任何对外契约/冻结 exec 形状）。 */
export const FLASH_LIVE_AUTH = Symbol('flash.liveAuth');
export const FLASH_FINAL_SUBMIT = Symbol('flash.finalSubmit');

function physicalReasonMap(reason) {
  switch (reason) {
    case 'identity-changed':
      return 'identity-changed';
    case 'ambiguous':
      return 'identity-ambiguous';
    case 'offline':
      return 'identity-offline';
    case 'session-changed':
      return 'session-generation-changed';
    case 'scan-failed':
      return 'catalog-scan-failed';
    case 'weak':
    case 'unverified':
      return 'identity-unknown';
    default:
      return typeof reason === 'string' && reason !== '' ? reason : 'identity-unknown';
  }
}

function stageForHardwareAction(action) {
  if (action === 'reset') return 'reset';
  if (action === 'probe') return 'probe';
  if (action === 'erase') return 'erase';
  return 'write';
}

async function checkPhysicalSerialBinding(services, scope, sessionId, expected, { strict = true } = {}) {
  const sessions = services?.sessions;
  if (sessions === null || sessions === undefined || typeof sessions.resolvePhysicalSerialTarget !== 'function') {
    return { ok: false, reason: 'identity-unverifiable' };
  }
  const physical = await sessions.resolvePhysicalSerialTarget({
    sessionId, scope, strict, portHint: expected?.endpoint ?? null,
  });
  if (physical?.ok !== true) {
    return { ok: false, reason: physicalReasonMap(physical?.reason) };
  }
  const liveBinding = typeof sessions.operationBindingOf === 'function'
    ? sessions.operationBindingOf(sessionId, { scope }) : physical.binding ?? null;

  if (expected !== null && Number.isInteger(expected.generation) && Number.isInteger(liveBinding?.generation)
    && liveBinding.generation !== expected.generation) {
    return { ok: false, reason: 'binding-mismatch' };
  }
  if (expected?.channelId !== undefined && expected.channelId !== null
    && (liveBinding?.channelId ?? physical.channelId) !== expected.channelId) {
    return { ok: false, reason: 'binding-mismatch' };
  }
  if (expected?.targetDeviceId !== undefined && expected.targetDeviceId !== null
    && (liveBinding?.targetDeviceId ?? physical.targetDeviceId) !== null
    && (liveBinding?.targetDeviceId ?? physical.targetDeviceId) !== expected.targetDeviceId) {
    return { ok: false, reason: 'binding-mismatch' };
  }
  if (physical.path === null || typeof expected?.endpoint !== 'string'
    || physical.path.toUpperCase() !== expected.endpoint.toUpperCase()) {
    return { ok: false, reason: 'identity-changed' };
  }
  return {
    ok: true,
    targetDeviceId: physical.targetDeviceId ?? liveBinding?.targetDeviceId ?? null,
    physicalStableId: physical.stableId,
  };
}

async function withSerialPhysicalLock(services, scope, sessionId, fn) {
  const sessions = services?.sessions;
  if (sessions !== null && sessions !== undefined && typeof sessions.withPhysicalTargetLock === 'function') {
    return sessions.withPhysicalTargetLock(`session:${sessionId}`, fn);
  }
  return fn();
}

/** 烧录自动判定：项目级令牌 + 真实会话目标绑定 + 动作影响 + 有效期/撤权。 */
function authorizeFlashGrant(ctx) {
  const action = ctx.params?.action;
  const impacts = FLASH_GRANT_IMPACTS[action];
  if (impacts === undefined) return { ok: true };
  const devSessionId = typeof ctx.params?.devSessionId === 'string' ? ctx.params.devSessionId.trim() : '';
  const sessions = ctx.services?.sessions;
  const binding = devSessionId !== '' && typeof sessions?.operationBindingOf === 'function'
    ? sessions.operationBindingOf(devSessionId, { scope: ctx.scope })
    : null;
  if (binding === null || typeof binding?.targetDeviceId !== 'string' || binding.targetDeviceId === '') {
    return { ok: false, reason: 'binding-unavailable', action, impacts, bound: false };
  }
  const requiredImpacts = action === 'flash' && ctx.params?.resetAfter === 'hard'
    ? ['write', 'reset']
    : impacts;
  return authorizeHostAction(ctx, {
    action,
    impacts: requiredImpacts,
    deviceId: binding.targetDeviceId,
    contextAction: requiredImpacts.length > 1 ? 'flash:hard-reset' : null,
  });
}

/** 审计归属项目：令牌绑定项目优先；global 调用方用显式 params.projectKey 或会话自身 project。 */
function auditProjectOf(ctx, sessionId = null) {
  const candidates = [ctx.scope?.projectKey, ctx.params?.projectKey];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '' && candidate.trim() !== 'uncategorized') {
      try { return resolveProjectKey(candidate); } catch { /* 试下一来源 */ }
    }
  }
  if (typeof sessionId === 'string' && sessionId !== '') {
    const found = sessionProjection(ctx.services, sessionId, ctx.scope);
    const project = found?.project ?? found?.projectKey ?? null;
    if (typeof project === 'string' && project !== 'uncategorized') {
      try { return resolveProjectKey(project); } catch { /* 无项目不写审计 */ }
    }
  }
  return null;
}

function hasSessionIdForAudit(ctx, explicitId = undefined) {
  return explicitId ?? ctx.params?.devSessionId ?? null;
}

async function recordFlashBlocked(ctx, auth) {
  const audit = ctx.services.audit;
  if (audit === null || typeof audit?.recordBestEffort !== 'function') return;
  const hasSession = auth.bound === true
    && typeof ctx.params?.devSessionId === 'string' && ctx.params.devSessionId.trim() !== '';
  const blockedProject = auditProjectOf(ctx, ctx.params?.devSessionId ?? null);
  await audit.recordBestEffort({
    client: auditClient(ctx),
    sessionId: hasSession ? ctx.params.devSessionId.trim() : ctx.action,
    sessionType: 'serial',
    ...(blockedProject === null ? {} : { project: blockedProject }),
    action: ctx.action,
    outcome: 'blocked',
    code: 'session/scope-required',
    details: {
      reason: `flash-${auth.reason}`,
      grantResult: auth.reason,
      ...auth.grantId === undefined ? {} : { grantId: auth.grantId },
    },
  });
}

/**
 * `serial.flash`（§4.4 C）：字段级契约是 `host/flash-tool.js` 的 `PARAMETERS`，
 * 参数原样交给它的 `execute`，结果原样返回（不在这里重新拼一遍烧录语义）。
 *
 * §4.4 的"返回"列写的就是「现有 `flash-tool.execute` 结果原样」：成功与失败同形
 * （`{ok, ...}` / `{ok:false,error}`），所以这里既不包 `{value}`、也不重造失败信封——
 * 再包一层就是动作面自造的第二套烧录结果。只有"根本没接上烧录面"才补 `flash/unavailable`。
 */

function withFlashStage(result, action) {
  if (result === null || typeof result !== 'object') return result;
  const fallback = action === 'reset' ? 'reset' : action === 'erase' ? 'erase' : action === 'probe' ? 'probe' : 'write';
  const detailStage = result.error?.details?.stage;
  const stage = typeof result.stage === 'string' && result.stage !== ''
    ? result.stage
    : typeof detailStage === 'string' && detailStage !== ''
      ? detailStage
      : fallback;
  const reason = result.error?.details?.reason ?? result.reset?.denialReason ?? null;
  const executed = result.executed === true;
  return {
    ...result,
    stage,
    executed,
    outcome: typeof result.outcome === 'string' ? result.outcome : executed ? 'unknown' : 'not-executed',
    retry: result.retry ?? { auto: false },
    ...(reason !== null && result.error?.details?.reason === undefined ? {} : {}),
  };
}

async function runSerialFlash(ctx) {
  const tool = ctx.services.flash;
  if (tool === null || typeof tool?.execute !== 'function') {
    return failure('flash/unavailable', '烧录面不可用');
  }
  const authorization = authorizeFlashGrant(ctx);
  if (authorization.ok && authorization.grant !== undefined && typeof ctx.recordAuthorization === 'function') {
    ctx.recordAuthorization({
      grantId: authorization.grant.id,
      expiresAt: authorization.grant.expiresAt,
      impact: [...authorization.impacts],
    });
  }
  if (!authorization.ok) {
    const denied = failure(
      'session/scope-required',
      `烧录动作 ${String(ctx.params?.action)} 未通过 Host 项目作用域/目标/影响/有效期自动判定`,
      {
        details: {
          reason: authorization.reason,
          action: authorization.action,
          ...authorization.grantId === undefined ? {} : { grantId: authorization.grantId },
        },
      },
    );
    await recordFlashBlocked(ctx, authorization);
    return denied;
  }
  // PR-1b：仅拦截有硬件写/复位/探测副作用的烧录动作；plan / history / dryRun 为只读零副作用，照常放行。
  const flashAction = ctx.params?.action;
  const flashMutating = ctx.params?.dryRun !== true
    && (flashAction === 'flash' || flashAction === 'erase' || flashAction === 'reset' || flashAction === 'probe');
  let flashOperation = null;
  if (flashMutating) {
    const targetSessionId = typeof ctx.params?.devSessionId === 'string' ? ctx.params.devSessionId.trim() : '';
    const flashTarget = sessionTakeoverTarget(ctx, targetSessionId, {
      path: typeof ctx.params?.portPath === 'string' && ctx.params.portPath.trim() !== '' ? ctx.params.portPath.trim() : null,
    });
    const flashConflict = findAgentTakeoverConflict(ctx, flashTarget);
    if (flashConflict !== null) {
      const blocked = await rejectOnTakeoverConflict(ctx, flashConflict, {
        sessionId: targetSessionId !== '' ? targetSessionId : null,
        sessionType: 'serial',
        extra: { executed: false, outcome: 'not-executed' },
      });
      return withFlashStage(blocked, flashAction);
    }
    flashOperation = beginAcceptedOperation(ctx, flashTarget, {
      kind: ACTION_NAMES.SERIAL[4],
      sessionId: targetSessionId !== '' ? targetSessionId : null,
    });
  }
  let result;
  let flashError = null;
  try {
    // 作用域字段（projectKey/scope/agent）与授权引用只用于授权与提示，绝不作为烧录参数下传；
    // 工具层显式拒绝任何 scope 字段，避免调用方伪造或误传。
    const {
      projectKey: _projectKey, scope: _scope, agent: _agent, grantRef: _grantRef,
      cleanupGrantRef: _cleanupGrantRef, ...flashParams
    } = ctx.params;
    const liveAuth = typeof ctx.beforeHardware === 'function' ? ctx.beforeHardware : null;
    const execContext = {
      // 唯一可信作用域：来自验证后的令牌/授权点，不读 exec 里的任何项目提示。
      scope: ctx.scope,
      signal: ctx.signal,
      // 第二阶段：取消信号会中止正在执行的 esptool（回收进程树）；工具在结果里区分
      // 执行前取消（not-executed）与执行中取消（executed:true, outcome:"unknown"）。
      operationId: ctx.operationId,
      cancelRequested: ctx.cancelRequested,
      ...(liveAuth === null ? {} : { [FLASH_LIVE_AUTH]: liveAuth }),
    };
    // 持久会话独立操作标注操作者（来自已验证令牌/客户端身份，不读调用参数）。
    // 非可枚举以保持既有 host-contract 的 exec 可枚举键集合不变，仅工具内部读取。
    Object.defineProperty(execContext, 'operator', {
      value: Object.freeze({
        actor: ctx.identity?.actor ?? null,
        kind: ctx.identity?.kind ?? null,
        agent: clientAgent(ctx),
        clientId: ctx.clientId ?? null,
      }),
      enumerable: false,
      configurable: false,
      writable: false,
    });
    result = await tool.execute(flashParams, execContext);
  } catch (error) {
    flashError = error;
    // 工具抛出来也要留痕：一次"没能给出结论"的烧录同样是有人动了设备。
    await recordFlashAudit(ctx, { ok: false, error: { code: serviceErrorCode(error, 'flash/write-failed') } });
    throw error;
  } finally {
    if (flashOperation !== null) {
      if (flashError !== null) {
        flashOperation.fail('flash-outcome-unverified', 'device-unverified');
      } else if (result?.executed !== true) {
        flashOperation.abandon();
      } else if (result?.outcome === 'succeeded') {
        flashOperation.settle('device-executed');
      } else {
        const reason = typeof result?.outcome === 'string' && result.outcome !== ''
          ? `flash-${result.outcome}`
          : 'flash-outcome-unverified';
        flashOperation.fail(reason, 'device-unverified');
      }
    }
  }
  await recordFlashAudit(ctx, result, result?.sessionId);
  return withFlashStage(result, ctx.params?.action);
}

/** 等待类失败保留服务层给出的完整 details（session/closed、cursor-expired 都要靠它）。 */
function waitFailure(error, fallback) {
  const code = serviceErrorCode(error, fallback);
  const details = error?.details !== null && typeof error?.details === 'object' && Object.keys(error.details).length > 0
    ? error.details
    : errorDetails(error);
  return failure(code, operationErrorMessage(error), details === undefined ? {} : { details });
}

/**
 * `serial.wait`（§3）：等待既有串口会话的 presence 事件（online/offline/ambiguous/suspended）。
 *
 * 不创建会话、不轮询快照：等待原语在 `SerialSession.waitForPresence`（与 `waitForOnline` 共用
 * 同一套 waiter/timer/abort/close settle）。`devSessionId` 的查找必须带调用方 scope。
 */
async function runSerialWait(ctx) {
  const { devSessionId: sessionId, event, afterCursor, timeoutMs, match } = ctx.params;
  const waitEvent = event ?? 'online';
  if (waitEvent === 'line') {
    if (!isPlainObject(match) || typeof match.contains !== 'string' || match.contains.length < 1 || match.contains.length > 128) {
      return validationFailure('event "line" requires match.contains (1–128 chars)');
    }
  } else if (match !== undefined) {
    return validationFailure('match is only valid with event "line"');
  }
  if (sessionTypeOf(ctx.services, sessionId, ctx.scope) !== 'serial') return notFound(sessionId);
  const session = resolveSession(ctx, sessionId);
  if (session === null) return notFound(sessionId);
  if (waitEvent === 'line') {
    if (typeof session.waitForLine !== 'function') {
      return failure('device/offline', 'Serial session does not support line waiting');
    }
    const lineOptions = {
      contains: match.contains,
      timeoutMs: timeoutMs ?? 30000,
      signal: ctx.signal,
    };
    if (afterCursor !== undefined) lineOptions.afterCursor = afterCursor;
    try {
      return ok(await session.waitForLine(lineOptions));
    } catch (error) {
      return waitFailure(error, 'session/validation-failed');
    }
  }
  if (typeof session.waitForPresence !== 'function') {
    return failure('device/offline', 'Serial session does not support presence waiting');
  }
  const options = {
    event: waitEvent,
    timeoutMs: timeoutMs ?? 30000,
    signal: ctx.signal,
  };
  if (afterCursor !== undefined) options.afterCursor = afterCursor;
  try {
    return ok(await session.waitForPresence(options));
  } catch (error) {
    return waitFailure(error, 'session/validation-failed');
  }
}

/**
 * `serial.raw.read`（§4.4 C）：按 `raw.bin` 的**文件偏移**分页读原始 RX 字节。
 *
 * 会话解析全部交给归档层（项目 hash + realpath，活跃/已关闭同一条路），动作层只转发；
 * `session/not-found`、`logs/raw-not-found`、`logs/raw-unavailable`、`logs/read-failed`
 * 都是归档层给出的域码，经 `serviceFailure` 原样透出，不在这里重新判一遍。
 * `mode` 只在缺省 base64 之外原样透传：路径解析属于归档层，动作层不认识任何路径。
 */
export async function runSerialRawRead(ctx) {
  const archive = ctx.services.logs?.archive;
  if (archive === null || typeof archive?.readRaw !== 'function') {
    return failure('session/log-archive-unavailable', '日志归档不可用');
  }
  const project = explicitProjectKeyOf(ctx);
  if (project.failure !== undefined) return project.failure;
  // D7 纵深防线：直接调用处理器（测试/内部）同样拒绝 mode，不依赖外层参数校验。
  if (ctx.params?.mode !== undefined) return validationFailure('mode 已移除：serial.raw.read 不再返回宿主路径');
  try {
    return ok(await archive.readRaw({
      projectKey: project.projectKey,
      sessionId: ctx.params.devSessionId,
      ...ctx.params.byteOffset === undefined ? {} : { byteOffset: ctx.params.byteOffset },
      ...ctx.params.maxBytes === undefined ? {} : { maxBytes: ctx.params.maxBytes },
    }));
  } catch (error) {
    return serviceFailure(error, 'logs/read-failed');
  }
}

/** 烧录失败的码取工具自己给的那一个；成功没有码（`null`）。 */
function flashResultCode(result) {
  const code = result?.ok === false ? result?.error?.code : null;
  return typeof code === 'string' && code !== '' ? code : null;
}

/**
 * 烧录那一行审计（§6：打开/关闭/改名/agent 写入/烧录/退出主机 + 守卫命中）。
 *
 * 只写"发生了什么"，不写"烧了什么"：固件路径、偏移、端口都不进文件（`details` 留空），
 * 命中哪台设备的线索留给会话日志。审计失败**不改变返回**——动作已经发生，
 * 写盘坏了也不能把它翻成失败（`recordBestEffort` 的约定），所以这里不 try/catch 抛错以外的分支。
 *
 * `sessionId` 取这次烧录实际解析并锁定的那个会话（有就填），让"谁在哪个会话上烧的"可追；
 * 没有可用身份时记动作名，不编一个假 id。
 */
async function recordFlashAudit(ctx, result, resolvedSessionId = undefined) {
  const audit = ctx.services.audit;
  if (audit === null || typeof audit?.recordBestEffort !== 'function') return;
  const code = flashResultCode(result);
  const failed = result?.ok === false;
  // 只绑定实际解析并锁定的目标（成功结果里的 sessionId）；失败且没有目标时记动作名，
  // 不把调用方请求的 id（可能跨项目/不存在）当成已绑定会话。
  const sessionId = typeof resolvedSessionId === 'string' && resolvedSessionId !== ''
    ? resolvedSessionId
    : (typeof result?.sessionId === 'string' && result.sessionId !== '' ? result.sessionId : ctx.action);
  await audit.recordBestEffort({
    client: auditClient(ctx),
    sessionId,
    sessionType: 'serial',
    ...(auditProjectOf(ctx, hasSessionIdForAudit(ctx, sessionId)) === null ? {} : { project: auditProjectOf(ctx, hasSessionIdForAudit(ctx, sessionId)) }),
    action: ctx.action,
    outcome: failed ? 'failed' : 'succeeded',
    code,
    details: flashAuditDetails(result),
  });
}

/** 烧录审计明细：只收白名单里的不透明标识/摘要/四轴值，固件路径与端口内容不进审计。 */
function flashAuditDetails(result) {
  if (result === null || typeof result !== 'object') return {};
  const fingerprint = result.fingerprint ?? result.plan?.fingerprint
    ?? (result.plan?.firmware !== null && typeof result.plan?.firmware === 'object' ? result.plan.firmware : null);
  const details = {};
  if (Array.isArray(result.evidenceRefs)) details.evidenceRefs = result.evidenceRefs;
  if (typeof result.flashId === 'string' && result.flashId !== '') details.flashId = result.flashId;
  if (typeof fingerprint?.imageSha256 === 'string' && fingerprint.imageSha256 !== '') {
    details.firmwareSha256 = fingerprint.imageSha256;
  }
  if (typeof fingerprint?.sourceElfSha256 === 'string' && fingerprint.sourceElfSha256 !== '') {
    details.sourceElfSha256 = fingerprint.sourceElfSha256;
  }
  if (typeof result.executed === 'boolean') details.executed = result.executed;
  if (Number.isInteger(result.exitCode)) details.exitCode = result.exitCode;
  if (typeof result.verification === 'string' && result.verification !== '') details.verification = result.verification;
  if (typeof result.device === 'string' && result.device !== '') details.device = result.device;
  if (typeof result.outcome === 'string' && result.outcome !== '') details.outcome = result.outcome;
  return details;
}

/**
 * §6：agent 写入成功后落一行主机级审计。
 *
 * 三条写路径（`serial.write` / `ssh.write` / `ssh.exec`）共用这一处实现，不许各抄一份。
 * 是否属于「agent 写入」只认验证后的能力（`capabilities.agentWriteAudit`）——root+shell
 * 是人类操作，不写；项目令牌伪报 shell 仍是 agent，必须写。只记"谁在哪台会话上做了什么"：
 * 命令全文、串口数据、密码、令牌都不进 `details`（留空）；守卫命中已由 `recordGuardBlock`
 * 记过，成功行不叠加。
 */
async function recordAgentWriteAudit(ctx, { sessionId, sessionType }) {
  if (ctx.capabilities?.agentWriteAudit !== true) return null;
  const audit = ctx.services.audit;
  if (audit === null || typeof audit?.recordBestEffort !== 'function') return null;
  return audit.recordBestEffort({
    client: auditClient(ctx),
    sessionId,
    sessionType,
    ...(auditProjectOf(ctx, hasSessionIdForAudit(ctx, sessionId)) === null ? {} : { project: auditProjectOf(ctx, hasSessionIdForAudit(ctx, sessionId)) }),
    action: ctx.action,
    outcome: 'succeeded',
    code: null,
    details: {},
  });
}

/**
 * 审计行里的 `client`（§6 字段：kind/pid/name，name 空就不写这条键）。
 *
 * `kind` 取验证后的身份（`identity.kind`），`actor` 因此来自 verified actor；
 * `name`/`pid` 是调用方可选展示标签，不影响权限与人机守卫。
 */
function auditClient(ctx) {
  const display = ctx.client !== null && typeof ctx.client === 'object' ? ctx.client : {};
  return {
    kind: ctx.identity.kind,
    pid: Number.isInteger(display.pid) ? display.pid : process.pid,
    ...typeof display.name === 'string' && display.name.trim() !== '' ? { name: display.name } : {},
  };
}

/**
 * `ssh.open`（§4.4 D）：档案 / 托管密钥 / 直连四种请求走 `sshConnect.open` 这一条装配入口。
 *
 * K3：`project` / `agent` 不是参数——请求对象只从参数表认识的键里挑，`...ctx.params`
 * 会把调用方伪造的 `agent`/`project` 一并带进装配层，这里不许整包透传。
 */
async function runSshOpen(ctx) {
  const connect = ctx.services.ssh;
  if (connect === null || typeof connect?.open !== 'function') {
    return failure('ssh/terminal-open-failed', 'No SSH terminal service is available');
  }
  const { host, port, user, identityFile, password, profileId, managedKey, name, projectKey } = ctx.params;
  // 项目级令牌永远以自己的项目为准（K3）；全局/非 MCP 入口必须显式给出真实项目键（D9）。
  const requestedProjectKey = typeof projectKey === 'string' ? projectKey.trim() : '';
  let effectiveProjectKey;
  try {
    effectiveProjectKey = ctx.scope.level === 'project'
      ? ctx.scope.projectKey
      : resolveProjectKey(requestedProjectKey);
  } catch (error) {
    return validationFailure(operationErrorMessage(error));
  }
  const sshOpenConflict = findAgentTakeoverConflict(ctx, {
    scope: ctx.scope,
    projectKey: effectiveProjectKey,
    targetDeviceId: ctx.params.targetDeviceId ?? null,
    workspaceDevSessionId: ctx.params.workspaceDevSessionId ?? null,
  });
  if (sshOpenConflict !== null) {
    return rejectOnTakeoverConflict(ctx, sshOpenConflict, { sessionType: 'ssh' });
  }
  const beforeSubmit = makeTakeoverSubmitGuard(ctx, () => ({
    scope: ctx.scope,
    projectKey: effectiveProjectKey,
    targetDeviceId: ctx.params.targetDeviceId ?? null,
    workspaceDevSessionId: ctx.params.workspaceDevSessionId ?? null,
  }));
  const request = {
    ...host === undefined ? {} : { host },
    ...port === undefined ? {} : { port },
    ...user === undefined ? {} : { user },
    ...identityFile === undefined ? {} : { identityFile },
    ...password === undefined ? {} : { password },
    ...profileId === undefined ? {} : { profileId },
    ...managedKey === undefined ? {} : { managedKey },
    ...name === undefined ? {} : { name },
    channel: channelOf(ctx.identity.kind),
    scope: ctx.scope.level === 'project'
      ? ctx.scope
      : { ...ctx.scope, projectKey: effectiveProjectKey },
    ...clientAgent(ctx) === null ? {} : { agent: clientAgent(ctx) },
    ...ctx.params.workspaceDevSessionId === undefined ? {} : { workspaceDevSessionId: ctx.params.workspaceDevSessionId },
    ...ctx.params.targetDeviceId === undefined ? {} : { targetDeviceId: ctx.params.targetDeviceId },
    ...typeof ctx.params.topicSessionId === 'string' && ctx.params.topicSessionId.trim() !== ''
      ? { topicSessionId: ctx.params.topicSessionId.trim() }
      : {},
    ...beforeSubmit === null ? {} : { beforeSubmit },
  };
  try {
    const session = await connect.open(request);
    return ok({ session: openedSession(ctx, session), ...session?.profile === undefined ? {} : { profile: session.profile } });
  } catch (error) {
    if (error?.[TAKEOVER_CONFLICT_ERROR] !== undefined) {
      return rejectOnTakeoverConflict(ctx, error[TAKEOVER_CONFLICT_ERROR], { sessionType: 'ssh' });
    }
    return failure(sshCode(error, 'ssh/terminal-open-failed'), errorMessage(error));
  }
}

/**
 * `ssh.write`（§4.4 D）：按调用方身份走两条路，输入仲裁（`TerminalInputArbiter`）与
 * 命令守卫都在会话对象里（M12 无旁路——动作层不许自己判命令，也不许先写再提示）。
 *
 * - 验证后的人类能力（`capabilities.humanTerminalInput`，只有 root shell 有）：走
 *   `service.writeTerminalInput`，并携带同一份能力供服务复核；仲裁里人类字节恒赢。
 * - 其余（agent 侧）：直写 `session.write(..., {source:'agent'})`——走仲裁租约 + 命令守卫；
 *   守卫命中即 `terminal/command-blocked`，一个字节都不进 PTY。项目令牌伪报 shell 也走这里。
 */
async function runSshWrite(ctx) {
  const { devSessionId: sessionId } = ctx.params;
  const service = ctx.services.sessions;
  if (service === null || typeof service?.writeTerminalInput !== 'function') {
    return failure('ssh/terminal-write-failed', 'No SSH terminal service is available');
  }
  const session = resolveSshSession(ctx, sessionId);
  if (session === null) return notFound(sessionId);
  const operationTarget = sessionTakeoverTarget(ctx, sessionId);
  const takeoverConflict = findAgentTakeoverConflict(ctx, operationTarget);
  if (takeoverConflict !== null) {
    return rejectOnTakeoverConflict(ctx, takeoverConflict, { sessionId, sessionType: 'ssh' });
  }
  const bytes = writeBytes(ctx.params);
  const beforeSubmit = makeTakeoverSubmitGuard(ctx, () => sessionTakeoverTarget(ctx, sessionId));
  const operation = beginAcceptedOperation(ctx, operationTarget, { kind: ACTION_NAMES.SSH[1], sessionId });
  try {
    let result;
    if (ctx.capabilities?.humanTerminalInput === true) {
      result = await service.writeTerminalInput(sessionId, bytes, { capabilities: ctx.capabilities });
    } else {
      result = await session.write(bytes, {
        source: 'agent',
        actor: 'agent',
        kind: 'input',
        operation: 'write',
        ...beforeSubmit === null ? {} : { beforeSubmit },
      });
    }
    const bytesWritten = Number.isInteger(result?.bytesWritten) ? result.bytesWritten : bytes.length;
    // §6：agent 写入成功落一行；守卫命中在上面已由 `recordGuardBlock` 记过，两行不叠加。
    await recordAgentWriteAudit(ctx, { sessionId, sessionType: 'ssh' });
    // SSH PTY 的 stream.write 回调只证明本地流接受了字节，不代表远端命令已结束；
    // 没有远端执行完成证据时保留未证实，绝不报静稳。
    operation?.unconfirm('device-execution-unverified', 'local-stream-accepted');
    return ok({ bytesWritten });
  } catch (error) {
    if (error?.[TAKEOVER_CONFLICT_ERROR] !== undefined) {
      operation?.abandon();
      return rejectOnTakeoverConflict(ctx, error[TAKEOVER_CONFLICT_ERROR], { sessionId, sessionType: 'ssh' });
    }
    // 守卫命中：码与 details 原样透出（§4.6 M2），并补一行主机级审计（§6 守卫行）。
    // 判命令仍是会话 + `ssh-command-guard.js` 的事，这里只记它已经给出的结论。
    if (error?.code === GUARD_BLOCKED_CODE) {
      operation?.abandon();
      await recordGuardBlock(ctx, {
        action: ctx.action,
        sessionId,
        rule: error.details?.rule,
        command: error.details?.command,
      });
    } else {
      operation?.fail(
        typeof error?.code === 'string' && error.code !== '' ? error.code : 'ssh/terminal-write-failed',
        'local-stream-accepted',
      );
    }
    // terminal/*（仲裁的 busy、守卫的 command-blocked）整族透传（§4.6 M2），
    // ssh/session 两族本来就在默认前缀清单里；守卫的 details（规则、提示）原样带出，
    // 与既有 `operationFailure` 同一口径。
    return failure(
      serviceErrorCode(error, 'ssh/terminal-write-failed'),
      operationErrorMessage(error),
      error?.details !== null && typeof error?.details === 'object' ? { details: error.details } : {},
    );
  } finally {
    if (operation?.isActive?.()) operation.fail('ssh/terminal-write-interrupted', 'local-stream-accepted');
  }
}

/**
 * `ssh.exec`（§4.4 D）：PTY 合并流——`stderr` 恒空、`stdout` 是命令区间的屏幕增量；
 * 退出码未知时 `exitCodeKnown:false` / `exitCode:null`。单飞由会话的 agent 租约保证。
 */
async function runSshExec(ctx) {
  const { devSessionId: sessionId, command } = ctx.params;
  const session = resolveSshSession(ctx, sessionId);
  if (session === null) return notFound(sessionId);
  const operationTarget = sessionTakeoverTarget(ctx, sessionId);
  const takeoverConflict = findAgentTakeoverConflict(ctx, operationTarget);
  if (takeoverConflict !== null) {
    return rejectOnTakeoverConflict(ctx, takeoverConflict, { sessionId, sessionType: 'ssh' });
  }
  const maxChars = ctx.params.maxChars ?? TIMEOUTS.SSH_EXEC_MAX_CHARS;
  // 守卫是否命中由会话自己的迁移点记下（动作层不判命令）；先取游标，跑完只看增量。
  // 游标是单调序号，不是 `getBlockedNotices()` 的长度：环满 20 条后长度不再增长。
  const noticesBefore = guardNoticeMark(session);
  const beforeSubmit = makeTakeoverSubmitGuard(ctx, () => sessionTakeoverTarget(ctx, sessionId));
  const operation = beginAcceptedOperation(ctx, operationTarget, { kind: ACTION_NAMES.SSH[2], sessionId });
  try {
    const outcome = await execCommand({
      session,
      command,
      timeoutMs: ctx.params.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      sentinel: ctx.params.sentinel !== false,
      sentinelText: typeof ctx.params.sentinel === 'string' ? ctx.params.sentinel : null,
      maxRows: DEFAULT_MAX_ROWS,
      maxChars,
      signal: ctx.signal,
      ...beforeSubmit === null ? {} : { beforeSubmit },
    });
    if (operation !== null) {
      if (outcome.completion === 'sentinel' || outcome.completion === 'shell-integration' || outcome.completion === 'prompt') {
        operation.settle('device-executed');
      } else {
        operation.unconfirm('exec-completion-unverified', 'local-stream-accepted');
      }
    }
    const screen = snapshotPayload(session, outcome.screen, { maxChars });
    // §6：agent 的 exec 成功落一行（命令全文不进文件——`details` 留空）。
    await recordAgentWriteAudit(ctx, { sessionId, sessionType: 'ssh' });
    return ok({
      // PTY 合并流：stdout 就是这份有界屏幕的行，stderr 恒为空字符串（§4.4 D）。
      // 动作层不许按标记区间重拼 stdout——那套区间逻辑只属于 `host/text.js`.
      stdout: screen.lines.join('\n'),
      stderr: '',
      exitCode: Number.isInteger(outcome.exitCode) ? outcome.exitCode : null,
      exitCodeKnown: outcome.exitCodeKnown === true,
      completion: outcome.completion,
      screen,
    });
  } catch (error) {
    if (error?.[TAKEOVER_CONFLICT_ERROR] !== undefined) {
      operation?.abandon();
      return rejectOnTakeoverConflict(ctx, error[TAKEOVER_CONFLICT_ERROR], { sessionId, sessionType: 'ssh' });
    }
    // 守卫命中会把这次写折成“取消”，所以「被拦」只能从会话记下的那条结论读出来。
    const blocked = guardBlockAfter(session, noticesBefore);
    if (blocked !== null) {
      operation?.abandon();
      await recordGuardBlock(ctx, { action: ctx.action, sessionId, rule: blocked, command });
      return failure(GUARD_BLOCKED_CODE, `Blocked by ${blocked.id}: ${blocked.title}`, {
        details: { rule: blocked, command, hint: GUARD_HINT },
      });
    }
    // 超时/取消/断链/写入失败：命令可能已经提交并在远端继续执行，不得销账报静稳。
    operation?.fail(
      typeof error?.code === 'string' && error.code !== '' ? error.code : 'ssh/exec-unconfirmed',
      'local-stream-accepted',
    );
    return failure(
      serviceErrorCode(error, 'ssh/exec-failed'),
      operationErrorMessage(error),
      error?.details !== null && typeof error?.details === 'object' ? { details: error.details } : {},
    );
  } finally {
    if (operation?.isActive?.()) operation.fail('ssh/exec-interrupted', 'local-stream-accepted');
  }
}

/** `ssh.snapshot`（§4.4 D，M11/N14）：形状就是工具面的 `screenPayload`，`maxRows`/`maxChars` 透传。 */
async function runSshSnapshot(ctx) {
  const { devSessionId: sessionId } = ctx.params;
  const session = resolveSshSession(ctx, sessionId);
  if (session === null) return notFound(sessionId);
  if (typeof session.getScreenSnapshot !== 'function') {
    return failure('ssh/screen-unavailable', `会话 ${sessionId} 没有终端屏幕`);
  }
  const maxRows = ctx.params.maxRows ?? DEFAULT_MAX_ROWS;
  const maxChars = ctx.params.maxChars ?? DEFAULT_MAX_CHARS;
  try {
    const snapshot = await session.getScreenSnapshot({ maxRows, maxChars });
    return ok(snapshotPayload(session, snapshot, { maxRows, maxChars }));
  } catch (error) {
    return failure(sshCode(error, 'ssh/snapshot-failed'), errorMessage(error));
  }
}

/** `ssh.read`（§4.4 D）：`screen` 读可见屏幕，`transcript` 读行日志。 */
async function runSshRead(ctx) {
  const { devSessionId: sessionId, limit } = ctx.params;
  const mode = ctx.params.mode ?? 'screen';
  const session = resolveSshSession(ctx, sessionId);
  if (session === null) return notFound(sessionId);
  const maxLines = Number.isInteger(limit) ? limit : DEFAULT_MAX_ROWS;
  try {
    if (mode === 'transcript') {
      const snapshot = typeof session.getSnapshot === 'function' ? session.getSnapshot() : null;
      const lines = Array.isArray(snapshot?.lines) ? snapshot.lines : [];
      const text = lines.map((line) => (typeof line?.text === 'string' ? line.text : String(line ?? '')))
        .slice(-maxLines)
        .join('\n');
      return ok({ mode: 'transcript', text, truncated: lines.length > maxLines });
    }
    if (typeof session.getScreenSnapshot !== 'function') {
      return failure('ssh/screen-unavailable', `会话 ${sessionId} 没有终端屏幕`);
    }
    const snapshot = await session.getScreenSnapshot({ maxRows: maxLines, maxChars: DEFAULT_MAX_CHARS });
    const screen = snapshotPayload(session, snapshot, { maxRows: maxLines });
    return ok({ mode: 'screen', text: screen.lines.join('\n'), truncated: screen.truncated });
  } catch (error) {
    return failure(sshCode(error, 'ssh/read-failed'), errorMessage(error));
  }
}

/** `ssh.wait`（§4.4 D）：等屏幕出现 `pattern`（正则）；到点是 `ssh/wait-timeout`，不是成功。 */
async function runSshWait(ctx) {
  const { devSessionId: sessionId, pattern } = ctx.params;
  const session = resolveSshSession(ctx, sessionId);
  if (session === null) return notFound(sessionId);
  const startedAt = ctx.now();
  try {
    const outcome = await waitForTerminal({
      session,
      screenRegex: pattern ?? null,
      idleMs: pattern === undefined ? 250 : null,
      timeoutMs: ctx.params.timeoutMs ?? TIMEOUTS.SSH_WAIT_MAX_MS,
      maxRows: DEFAULT_MAX_ROWS,
      maxChars: DEFAULT_MAX_CHARS,
      signal: ctx.signal,
    });
    const screen = snapshotPayload(session, outcome.screen, { maxChars: DEFAULT_MAX_CHARS });
    return ok({ matched: true, text: screen.lines.join('\n'), elapsedMs: ctx.now() - startedAt });
  } catch (error) {
    return failure(sshCode(error, 'ssh/wait-failed'), errorMessage(error), { details: errorDetails(error) });
  }
}

/**
 * `ssh.interrupt`（§4.4 D）：发一次 0x03（Ctrl+C）字节；不幂等。
 *
 * 与 `ssh.write` 同一套身份路由：agent 侧带 `control:true`（可取消自己在飞的租约排队），
 * 人工侧走 `writeHuman`（人类恒赢）。键名走 `terminal-keys` 的既有词汇，不另造。
 */
async function runSshInterrupt(ctx) {
  const { devSessionId: sessionId } = ctx.params;
  const session = resolveSshSession(ctx, sessionId);
  if (session === null) return notFound(sessionId);
  const operationTarget = sessionTakeoverTarget(ctx, sessionId);
  const takeoverConflict = findAgentTakeoverConflict(ctx, operationTarget);
  if (takeoverConflict !== null) {
    return rejectOnTakeoverConflict(ctx, takeoverConflict, { sessionId, sessionType: 'ssh' });
  }
  const agentSide = ctx.capabilities?.humanTerminalInput !== true;
  const beforeSubmit = agentSide ? makeTakeoverSubmitGuard(ctx, () => sessionTakeoverTarget(ctx, sessionId)) : null;
  const operation = beginAcceptedOperation(ctx, operationTarget, { kind: ACTION_NAMES.SSH[6], sessionId });
  try {
    await session.write(Buffer.from([0x03]), {
      ...agentSide ? { source: 'agent', actor: 'agent', transcriptText: '[AI] keys Ctrl+C' } : { source: 'human' },
      kind: 'key',
      keys: ['Ctrl+C'],
      control: true,
      ...beforeSubmit === null ? {} : { beforeSubmit },
    });
    // Ctrl+C 的本地流写入成功不等于远端命令已经结束；保留未证实。
    operation?.unconfirm('device-execution-unverified', 'local-stream-accepted');
    return ok({ ctrlC: true });
  } catch (error) {
    if (error?.[TAKEOVER_CONFLICT_ERROR] !== undefined) {
      operation?.abandon();
      return rejectOnTakeoverConflict(ctx, error[TAKEOVER_CONFLICT_ERROR], { sessionId, sessionType: 'ssh' });
    }
    operation?.fail(
      typeof error?.code === 'string' && error.code !== '' ? error.code : 'ssh/interrupt-failed',
      'local-stream-accepted',
    );
    return failure(
      serviceErrorCode(error, 'ssh/interrupt-failed'),
      operationErrorMessage(error),
      error?.details !== null && typeof error?.details === 'object' ? { details: error.details } : {},
    );
  } finally {
    if (operation?.isActive?.()) operation.fail('ssh/interrupt-interrupted', 'local-stream-accepted');
  }
}

/** `ssh.resize`（§4.4 D）：同尺寸无副作用（会话对象自己判）。 */
function runSshResize(ctx) {
  const { devSessionId: sessionId, cols, rows } = ctx.params;
  const service = ctx.services.sessions;
  if (service === null || typeof service?.resizeTerminal !== 'function') {
    return failure('ssh/resize-failed', 'No SSH terminal service is available');
  }
  if (resolveSshSession(ctx, sessionId) === null) return notFound(sessionId);
  const takeoverConflict = findAgentTakeoverConflict(ctx, sessionTakeoverTarget(ctx, sessionId));
  if (takeoverConflict !== null) {
    return rejectOnTakeoverConflict(ctx, takeoverConflict, { sessionId, sessionType: 'ssh' });
  }
  try {
    const result = service.resizeTerminal(sessionId, cols, rows);
    return ok({
      cols: Number.isInteger(result?.cols) ? result.cols : cols,
      rows: Number.isInteger(result?.rows) ? result.rows : rows,
    });
  } catch (error) {
    return failure(sshCode(error, 'ssh/resize-failed'), errorMessage(error));
  }
}

/** `logs.read`（§4.4 E）：按 `offsetBytes` 分页读，不整份入内存；作用域来自令牌。 */
async function runLogsRead(ctx) {
  const archive = ctx.services.logs?.archive;
  if (archive === null || typeof archive?.read !== 'function') {
    return failure('session/log-archive-unavailable', '日志归档不可用');
  }
  const project = explicitProjectKeyOf(ctx);
  if (project.failure !== undefined) return project.failure;
  try {
    return ok(await archive.read({
      projectKey: project.projectKey,
      sessionId: ctx.params.devSessionId,
      ...ctx.params.directoryName === undefined ? {} : { directoryName: ctx.params.directoryName },
      ...ctx.params.offsetBytes === undefined ? {} : { offsetBytes: ctx.params.offsetBytes },
      ...ctx.params.maxBytes === undefined ? {} : { maxBytes: ctx.params.maxBytes },
    }));
  } catch (error) {
    // 归档层的失败自带域码与 details（如越界读的 offsetBytes/sizeBytes）：原样带出，
    // 不在动作层折成只有 cause 的那一份。
    return failure(
      serviceErrorCode(error, 'logs/read'),
      operationErrorMessage(error),
      { details: error?.details },
    );
  }
}

/**
 * `logs.prune`（§4.4 E）：作用域**永不为 global**——项目级令牌只能是绑定项目；
 * root 未给 `projectKey` 也必须显式给出真实项目键（D9），不再落 `uncategorized`。
 * `pruneAllProjects()` 只由定时清理调用，不是本动作。
 */
async function runLogsPrune(ctx) {
  const archive = ctx.services.logs?.archive;
  if (archive === null || typeof archive?.prune !== 'function') {
    return failure('session/log-archive-unavailable', '日志归档不可用');
  }
  const project = explicitProjectKeyOf(ctx);
  if (project.failure !== undefined) return project.failure;
  const { projectKey } = project;
  try {
    const result = await archive.prune({
      projectKey,
      ...ctx.params.days === undefined ? {} : { days: ctx.params.days },
      ...ctx.params.maxBytes === undefined ? {} : { maxBytes: ctx.params.maxBytes },
      dryRun: ctx.params.dryRun === true,
      // 活动会话由服务给：动作层不许猜"哪些还开着"。
      activeSessionIds: typeof ctx.services.sessions?.listOpenSessionIds === 'function'
        ? ctx.services.sessions.listOpenSessionIds()
        : [],
    });
    // 原始日志裁剪不删除持久会话/轮次摘要：只在对应轮次记 gap 缺口。
    if (result?.dryRun !== true && typeof ctx.services.sessions?.noteArchivePruned === 'function') {
      ctx.services.sessions.noteArchivePruned({
        projectKey,
        removed: Array.isArray(result?.removed) ? result.removed : [],
        dryRun: false,
      });
    }
    return ok(result);
  } catch (error) {
    // 清理失败是领域失败（归档层的 session/* 码原样），不是 host/internal。
    return failure(
      serviceErrorCode(error, 'session/prune-failed'),
      operationErrorMessage(error),
      { details: error?.details },
    );
  }
}

/** `ssh.archive.get`（§4.4 E）：可见性按**归档记录自己的 `projectKey`** 判，不看活动会话。 */
async function runSshArchiveGet(ctx) {
  const service = ctx.services.sessions;
  if (service === null || typeof service?.getSshTerminalArchive !== 'function') {
    return failure('ssh/archive-unavailable', 'No SSH terminal archive service is available');
  }
  const { devSessionId: sessionId } = ctx.params;
  let archive;
  try {
    archive = await service.getSshTerminalArchive(sessionId);
  } catch (error) {
    return failure('ssh/archive-failed', errorMessage(error));
  }
  if (archive === null || archive === undefined) return failure('ssh/archive-not-found', `没有会话 ${sessionId} 的归档`);
  if (!entryVisible(archive, ctx.scope)) return failure('ssh/archive-not-found', `没有会话 ${sessionId} 的归档`);
  return ok({ archive });
}

/** `ssh.archive.now`（§4.4 E，N16）：只写归档记录、**不关闭会话**；内容按当次屏幕重建。 */
async function runSshArchiveNow(ctx) {
  const { devSessionId: sessionId } = ctx.params;
  const service = ctx.services.sessions;
  if (service === null || typeof service?.archiveSshTerminal !== 'function') {
    return failure('ssh/archive-unavailable', 'No SSH terminal archive service is available');
  }
  if (resolveSshSession(ctx, sessionId) === null) return notFound(sessionId);
  const takeoverConflict = findAgentTakeoverConflict(ctx, sessionTakeoverTarget(ctx, sessionId));
  if (takeoverConflict !== null) {
    return rejectOnTakeoverConflict(ctx, takeoverConflict, { sessionId, sessionType: 'ssh' });
  }
  try {
    const archive = await service.archiveSshTerminal(sessionId);
    return ok({
      archived: true,
      sessionId,
      name: typeof archive?.name === 'string' ? archive.name : '',
      lines: Array.isArray(archive?.lines) ? archive.lines.length : 0,
    });
  } catch (error) {
    // 存档失败只认 ssh/ 一族：别的码是宿主自己的，报出来会误导成传输问题。
    return failure(serviceErrorCode(error, 'ssh/archive-failed', ERROR_CODE_FAMILIES.ssh), errorMessage(error));
  }
}

/** 客户端种类 → 会话元数据里的 channel（`host/session-origin.js` 的既有映射）。 */
function channelOf(kind) {
  if (kind === 'shell') return 'panel';
  if (kind === 'cli') return 'cli';
  return 'tool';
}

/**
 * 打开会话时写进 `meta.agent` 的身份：来自**令牌记录**（`/client/register` 时给的 `agent`），
 * 不从 `params` 取（K3）。root token（壳）没有记录，返回 `null`。
 */
function clientAgent(ctx) {
  const agent = ctx.clientRecord?.agent;
  return typeof agent === 'string' && agent !== '' ? agent : null;
}

/** §3.5：去 C0/C1 控制字符与 U+007F。打开与改名共用一个判据，不写两份正则。 */
const stripControlChars = (value) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

/** §3.5：名字 trim 后 1–40、去控制字符；空串/纯空白是 `null`（拒绝）。 */
function cleanName(value) {
  if (typeof value !== 'string') return null;
  const stripped = stripControlChars(value).trim();
  if (stripped === '' || stripped.length > 40) return null;
  return stripped;
}

/**
 * 一次动作的完整参数校验：整体形状 + 逐个参数（顺序与 §4.4 表一致，只报第一个问题）。
 *
 * 动作名不在这里写字面量（G4），提示里的名字用绑好的那一个。
 */
function parseParams(row, params) {
  if (row.needsObject === true && !isPlainObject(params)) return `${row.action} 的参数必须是一个对象`;
  const source = isPlainObject(params) ? params : {};
  if (row.action === SSH_OPEN_ACTION) {
    // 直连（没有 profileId）必须给 host + user；给了档案就由档案补这两个字段。
    if (source.profileId === undefined) {
      for (const name of SSH_OPEN_DIRECT_REQUIREMENTS) {
        if (source[name] === undefined) return `${name}：${name} 必须是非空字符串`;
      }
    }
  }
  for (const [name, check] of Object.entries(row.P)) {
    const problem = check(source);
    if (typeof problem === 'string' && problem !== '') return `${name}：${problem}`;
  }
  return null;
}

/** `host.status`（§4.4 A）：宿主字段 + 本次令牌作用域下的会话投影（同一份 `listSessions`）。 */
function reportTimeMs(value, label) {
  if (value === undefined) return null;
  if (Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return Date.parse(value);
  return Number.NaN;
}

/**
 * `host.status` 的第三阶段跨周期报告分支：只有调用方给了报告查询参数才启用；
 * 缺省仍返回 `{host,sessions}`（既有返回形状不变）。只读时间线+烧录记录，
 * 不调用 sessions/catalog/transport，零设备请求。
 */
async function runHostStatusReport(ctx) {
  const evidence = ctx.services.evidence ?? ctx.services.deviceEvidence ?? null;
  if (evidence === null || typeof evidence?.report !== 'function') {
    return failure(INTERNAL, '设备跨周期证据服务不可用');
  }
  const params = ctx.params ?? {};
  const rawIds = [];
  for (const name of ['deviceId', 'stableId']) {
    if (params[name] !== undefined) rawIds.push(params[name]);
  }
  if (Array.isArray(params.stableIds)) rawIds.push(...params.stableIds);
  const deviceIds = [];
  for (const raw of rawIds) {
    const normalized = normalizeRequestedIdentity(raw);
    if (normalized === null || !isStrongPortIdentity(normalized)) {
      return validationFailure('deviceId/stableId 必须是强稳定身份（不能是 COM 端口）');
    }
    if (!deviceIds.includes(normalized)) deviceIds.push(normalized);
  }
  if (deviceIds.length > TIMELINE_MAX_REPORT_DEVICES) {
    return validationFailure(`一次最多查询 ${TIMELINE_MAX_REPORT_DEVICES} 台设备`);
  }
  const fromMs = reportTimeMs(params.from, 'from');
  const toMs = reportTimeMs(params.to, 'to');
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return validationFailure('from/to 必须是 ISO 时间或非负毫秒整数');
  if (fromMs !== null && toMs !== null && fromMs > toMs) return validationFailure('from 不能晚于 to');
  if (params.sinceSeq !== undefined && params.sinceCursor !== undefined && params.sinceSeq !== params.sinceCursor) {
    return validationFailure('sinceSeq 与 sinceCursor 只能给一个');
  }
  const sinceSeq = params.sinceSeq ?? params.sinceCursor ?? null;
  const project = explicitProjectKeyOf(ctx);
  if (project.failure !== undefined) return project.failure;
  try {
    const report = await evidence.report({
      projectKey: project.projectKey,
      deviceIds: deviceIds.length > 0 ? deviceIds : null,
      from: fromMs,
      to: toMs,
      sinceSeq,
      now: ctx.now(),
      verifyEvidence: params.verifyEvidence === true,
      expectedFirmwareSha256: params.expectedFirmwareSha256 ?? null,
    });
    return ok(report);
  } catch (error) {
    if (error instanceof RangeError) return validationFailure(error.message);
    return failure(INTERNAL, operationErrorMessage(error));
  }
}

function runHostStatus(ctx) {
  const params = ctx.params ?? {};
  const reportRequested = ['deviceId', 'stableId', 'stableIds', 'from', 'to', 'sinceSeq', 'sinceCursor',
    'verifyEvidence', 'expectedFirmwareSha256'].some((name) => params[name] !== undefined);
  if (reportRequested) return runHostStatusReport(ctx);
  const service = ctx.services.sessions;
  const listed = service !== null && typeof service?.listSessions === 'function'
    ? service.listSessions({ scope: ctx.scope })
    : [];
  const reported = typeof ctx.bindings.hostStatus === 'function' ? ctx.bindings.hostStatus() : {};
  return ok({
    host: {
      state: typeof reported?.state === 'string' ? reported.state : 'running',
      pid: Number.isInteger(reported?.pid) ? reported.pid : process.pid,
      startedAt: reported?.startedAt ?? null,
      protocol: PROTOCOL_VERSION,
    devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
      version: typeof reported?.version === 'string' ? reported.version : null,
      shell: {
        attached: reported?.shell?.attached === true,
        pid: Number.isInteger(reported?.shell?.pid) ? reported.shell.pid : null,
        windowOpen: reported?.shell?.windowOpen === true,
      },
      ...(reported?.liveness === null || reported?.liveness === undefined ? {} : {
        occupancy: {
          exclusive: reported.liveness.exclusive === true,
          reasons: Array.isArray(reported.liveness.reasons) ? reported.liveness.reasons : [],
          tasks: Array.isArray(reported.liveness.tasks) ? reported.liveness.tasks : [],
          clients: Array.isArray(reported.liveness.clients)
            ? reported.liveness.clients.map((client) => ({
              kind: client.kind,
              known: client.known === true,
              activeOps: Number.isInteger(client.activeOps) ? client.activeOps : 0,
            }))
            : [],
        },
      }),
    },
    sessions: Array.isArray(listed) ? withActive(service, ctx.scope, listed) : [],
  });
}

/** `sessions.list`（§4.4 B）：唯一数据源是 `listSessions({scope})`，动作层不筛数组。 */
function runSessionsList(ctx) {
  const service = ctx.services.sessions;
  if (service === null || typeof service?.listSessions !== 'function') {
    return failure('session/list-failed', '会话服务不可用');
  }
  const {
    devSessionId,
    cursor: persistentCursor,
    limit: persistentLimit,
    groupByWorkspace,
  } = ctx.params;
  if (devSessionId !== undefined) {
    if (groupByWorkspace === true) {
      return validationFailure('devSessionId 不能与 groupByWorkspace 同时使用');
    }
    if (typeof service?.listPersistentSessionRounds !== 'function') {
      return failure('session/persistent-unavailable', '持久会话服务不可用');
    }
    try {
      const page = service.listPersistentSessionRounds(devSessionId.trim(), {
        scope: ctx.scope,
        ...persistentCursor === undefined ? {} : { cursor: persistentCursor },
        ...persistentLimit === undefined ? {} : { limit: persistentLimit },
      });
      if (page === null) {
        return failure('session/not-found', `没有持久会话 ${devSessionId}`);
      }
      return ok(page);
    } catch (error) {
      return serviceFailure(error, 'session/persistent-failed');
    }
  }
  // 观测数据源：把 debug-tool-service 的只读会话状态并入同一份 sessions/reset 投影；
  // 老/桩服务没有该数据源时返回 null，保持旧返回形状不变。
  const observed = observeSessionsWithDebug(
    service.listSessions({ scope: ctx.scope }),
    ctx.services.debugTools,
    ctx.scope,
  );
  const { debugSessions } = observed;
  const active = withActive(service, ctx.scope, observed.sessions);
  // 明窗持久卡叠加层：真实服务提供 listPersistentSessions 时附加；桩服务保持旧严格形状。
  const persistentPaged = persistentCursor !== undefined || persistentLimit !== undefined;
  let persistentSessions = null;
  let persistentPage = null;
  if (persistentPaged) {
    if (typeof service?.listPersistentSessionsPage !== 'function') {
      return failure('session/persistent-unavailable', '持久会话服务不可用');
    }
    try {
      persistentPage = service.listPersistentSessionsPage({
        scope: ctx.scope,
        ...persistentCursor === undefined ? {} : { cursor: persistentCursor },
        ...persistentLimit === undefined ? {} : { limit: persistentLimit },
      });
      persistentSessions = persistentPage.items;
    } catch (error) {
      return serviceFailure(error, 'session/persistent-failed');
    }
  } else {
    persistentSessions = typeof service?.listPersistentSessions === 'function'
      ? service.listPersistentSessions({ scope: ctx.scope })
      : null;
  }
  const persistentStorage = typeof service?.persistentStorageStatus === 'function'
    ? service.persistentStorageStatus()
    : null;
  if (ctx.params.groupByWorkspace === true) {
    const groups = new Map();
    for (const row of active) {
      const workspaceId = row.workspaceDevSessionId ?? row.devSessionId ?? row.id;
      if (!groups.has(workspaceId)) {
        groups.set(workspaceId, {
          devSessionId: workspaceId,
          projectKey: row.projectKey ?? row.project ?? null,
          targetDeviceId: row.targetDeviceId ?? null,
          executionHostIds: [],
          channels: [],
          cards: [],
        });
      }
      const group = groups.get(workspaceId);
      if (row.targetDeviceId != null && group.targetDeviceId === null) group.targetDeviceId = row.targetDeviceId;
      if (typeof row.executionHostId === 'string' && row.executionHostId !== ''
        && !group.executionHostIds.includes(row.executionHostId)) {
        group.executionHostIds.push(row.executionHostId);
      }
      group.channels.push({
        channelId: row.channelId,
        devSessionId: workspaceId,
        source: row.source ?? row.sessionType,
        role: row.sessionType,
        endpointId: row.endpointId ?? null,
        targetDeviceId: row.targetDeviceId ?? null,
        executionHostId: row.executionHostId ?? null,
        generation: row.generation ?? null,
        state: row.state,
        sessionId: row.id,
      });
      group.cards.push(row);
    }
    return ok({
      projectKey: ctx.scope.level === 'project' ? ctx.scope.projectKey : null,
      sessions: active,
      ...debugSessions === null ? {} : { debugSessions },
      ...persistentSessions === null ? {} : { persistentSessions },
      ...persistentPage === null ? {} : {
        total: persistentPage.total,
        limit: persistentPage.limit,
        nextCursor: persistentPage.nextCursor,
        hasMore: persistentPage.hasMore,
        persistentTotal: persistentPage.total,
      },
      ...persistentStorage === null ? {} : { persistentStorage },
      workspaces: [...groups.values()],
    });
  }
  return ok({
    // 解析后真正用的键：项目级 = 绑定键，壳 global = null（不是"全机列表"的借口）。
    projectKey: ctx.scope.level === 'project' ? ctx.scope.projectKey : null,
    sessions: active,
    ...debugSessions === null ? {} : { debugSessions },
    ...persistentSessions === null ? {} : { persistentSessions },
    ...persistentPage === null ? {} : {
      total: persistentPage.total,
      limit: persistentPage.limit,
      nextCursor: persistentPage.nextCursor,
      hasMore: persistentPage.hasMore,
      persistentTotal: persistentPage.total,
    },
    ...persistentStorage === null ? {} : { persistentStorage },
  });
}

/**
 * 投影里的 `active`：服务给的是常量 `false`，"谁是这个项目的活动会话"由 `sessions.activate`
 * 记在动作层的活动表里。这里只**补这一个布尔**，不增删条目、不重排——`listSessions` 仍是
 * 唯一数据源，过滤仍在服务侧（陷阱二不破）。
 */
function withActive(service, scope, sessions) {
  if (!Array.isArray(sessions)) return [];
  const active = typeof service?.activeSessions?.current === 'function' ? service.activeSessions.current(scope) : null;
  if (active === null || active === undefined) return sessions;
  return sessions.map((entry) => (entry?.id === active ? { ...entry, active: true } : entry));
}

/** `sessions.get`（§4.4 B）：投影取自 `listSessions({scope})`，`stats` 按需附上。 */
function runSessionsGet(ctx) {
  const { devSessionId: sessionId } = ctx.params;
  const projection = sessionProjection(ctx.services, sessionId, ctx.scope);
  if (projection === null) return failure('session/not-found', `没有会话 ${sessionId}`);
  const value = { session: projection };
  if (Array.isArray(ctx.params.include) && ctx.params.include.includes('stats')) {
    value.stats = sessionStats(sessionOf(ctx.services, sessionId, ctx.scope, projection.sessionType)) ?? {};
  }
  return ok(value);
}

/** `logs.sessions`（§4.4 E）：`archive.listSessions({projectKey})` 原样（归档层是异步，必须 await）。 */
async function runLogsSessions(ctx) {
  const archive = ctx.services.logs?.archive;
  if (archive === null || typeof archive?.listSessions !== 'function') {
    return failure('session/log-archive-unavailable', '日志归档不可用');
  }
  const project = explicitProjectKeyOf(ctx);
  if (project.failure !== undefined) return project.failure;
  try {
    return ok({ sessions: await archive.listSessions({ projectKey: project.projectKey }) });
  } catch (error) {
    // 归档层的失败自带域码与 details：与 logs.read 同口径原样带出，不只留 cause。
    return failure(
      serviceErrorCode(error, 'session/log-read-failed'),
      operationErrorMessage(error),
      { details: error?.details },
    );
  }
}

/** `logs.settings`（§4.4 E，B7）：`{settings:{…}}` 保持包一层。 */
function runLogsSettings(ctx) {
  const settings = ctx.services.logs?.archive?.settings;
  if (settings === null || typeof settings !== 'object') {
    return failure('session/log-archive-unavailable', '日志归档设置不可用');
  }
  return ok({ settings: { ...settings } });
}

/* ─────────────────────────── 入口 ─────────────────────────── */

/**
 * 分派器：一次请求只有一次鉴权、一次参数校验、一次处理器调用。
 *
 * @param {{
 *   clientRegistry: { authorize: Function },
 *   services?: object,
 *   bindings?: object,
 *   now?: () => number,
 * }} options
 */
export function createActionDispatcher({
  clientRegistry,
  services = {},
  bindings = {},
  now = Date.now,
  operations = null,
  controlAuthorizer = null,
  updateActivity = null,
} = {}) {
  if (clientRegistry === null || typeof clientRegistry?.authorize !== 'function') {
    throw new TypeError('createActionDispatcher 需要 clientRegistry.authorize（唯一授权点）');
  }
  const authorizer = controlAuthorizer
    ?? services.controlAuthorizer
    ?? createControlAuthorizer({ now });
  const rows = new Map(BOUND.map((row) => [row.action, row]));
  const shellRows = new Map(SHELL_BOUND);
  // F2：登记表可注入（测试要数 timers/listeners），生产由分派器自己建一份。
  const operationRegistry = operations ?? createOperationRegistry({ now });

  /**
   * 把请求参数里的项目提示（`projectKey` 与 `scope.projectKey`）交由注册表解析。
   * 只读克隆，不改调用方请求对象；非路径/未命中/注册表缺席/读取失败都保持原值。
   */
  async function resolveProjectHints(body, registryServices) {
    const projects = registryServices?.projects;
    if (projects === null || typeof projects !== 'object'
      || typeof projects.resolveProjectInput !== 'function') {
      return body;
    }
    const params = isPlainObject(body.params) ? body.params : null;
    if (params === null) return body;
    const resolveOne = async (value) => {
      if (typeof value !== 'string') return value;
      try {
        const resolved = await projects.resolveProjectInput(value);
        return typeof resolved === 'string' ? resolved : value;
      } catch {
        return value;
      }
    };
    let nextParams = params;
    let changed = false;
    if (Object.hasOwn(params, 'projectKey')) {
      const resolved = await resolveOne(params.projectKey);
      if (resolved !== params.projectKey) {
        nextParams = { ...nextParams, projectKey: resolved };
        changed = true;
      }
    }
    if (isPlainObject(nextParams.scope) && Object.hasOwn(nextParams.scope, 'projectKey')) {
      const resolved = await resolveOne(nextParams.scope.projectKey);
      if (resolved !== nextParams.scope.projectKey) {
        nextParams = { ...nextParams, scope: { ...nextParams.scope, projectKey: resolved } };
        changed = true;
      }
    }
    return changed ? { ...body, params: nextParams } : body;
  }

  /**
   * 目标/令牌/授权实时核验闭包：绑定项目、会话/通道/代次/稳定身份/端点与实时授权。
   * 不读取会话缓存之外的硬件事实；驱动提交前的新鲜物理目录枚举由 beforeHardware 临界区完成。
   */
  function makeLiveCheck(scope, clientRecord, clientId, liveAuthorize, request = {}) {
    const { action, impacts, deviceId, contextAction = null, sessionId = null, expected = null } = request ?? {};
    const checkLive = () => {
    const live = typeof liveAuthorize === 'function' ? liveAuthorize() : null;
    if (live === null || live.scope?.level !== 'project' || live.scope.projectKey !== scope.projectKey) {
      return { ok: false, reason: 'authorization-revoked' };
    }
    let effectiveDeviceId = deviceId;
    if (sessionId !== null || expected !== null) {
      if (expected === null || typeof expected !== 'object') return { ok: false, reason: 'target-unknown' };
      if (expected.projectKey !== scope.projectKey || expected.projectKey !== live.scope.projectKey
        || typeof expected.sessionId !== 'string' || expected.sessionId !== sessionId) {
        return { ok: false, reason: 'binding-mismatch' };
      }
      const sessions = services?.sessions;
      if (sessions === null || sessions === undefined
        || typeof sessions.operationBindingOf !== 'function'
        || typeof sessions.findSerialSession !== 'function') {
        return { ok: false, reason: 'binding-unavailable' };
      }
      // 与换绑互斥：同步重读可信会话登记中的实时绑定与当前会话实例。
      const binding = sessions.operationBindingOf(expected.sessionId, { scope: live.scope });
      if (binding === null || typeof binding !== 'object'
        || binding.targetDeviceId !== expected.targetDeviceId
        || binding.channelId !== expected.channelId
        || binding.generation !== expected.generation) {
        return { ok: false, reason: 'binding-mismatch' };
      }
      if (typeof deviceId === 'string' && deviceId !== binding.targetDeviceId) {
        return { ok: false, reason: 'binding-mismatch' };
      }
      const liveSession = sessions.findSerialSession({ sessionId: expected.sessionId, scope: live.scope });
      if (liveSession === null || liveSession === undefined) return { ok: false, reason: 'binding-mismatch' };
      if (expected.session !== undefined && liveSession !== expected.session) {
        return { ok: false, reason: 'binding-mismatch' };
      }
      const identity = typeof liveSession.getIdentity === 'function' ? liveSession.getIdentity() : null;
      if (identity === null || typeof identity !== 'object') return { ok: false, reason: 'identity-unknown' };
      if (identity.id !== expected.sessionId
        || typeof expected.stableId !== 'string' || expected.stableId === ''
        || identity.stableId !== expected.stableId) {
        return { ok: false, reason: 'identity-mismatch' };
      }
      const endpoint = typeof identity.path === 'string' ? identity.path.toUpperCase() : null;
      if (endpoint === null || typeof expected.endpoint !== 'string'
        || endpoint !== expected.endpoint.toUpperCase()) {
        return { ok: false, reason: 'binding-mismatch' };
      }
      if (Number.isInteger(expected.generation) && Number.isInteger(identity.generation)
        && identity.generation !== expected.generation) {
        return { ok: false, reason: 'binding-mismatch' };
      }
      if (identity.state === 'closed' || identity.state === 'disconnected'
        || identity.state === 'waiting-device' || identity.state === 'ambiguous' || identity.state === 'error') {
        return { ok: false, reason: 'binding-mismatch' };
      }
      if (expected.state !== undefined && expected.state !== null && identity.state !== expected.state) {
        return { ok: false, reason: 'binding-mismatch' };
      }
      effectiveDeviceId = binding.targetDeviceId;
    }
    if (typeof effectiveDeviceId !== 'string' || effectiveDeviceId === '') {
      return { ok: false, reason: 'binding-unavailable' };
    }
    const authSource = authorizer ?? services?.controlAuthorizer ?? null;
    if (typeof authSource?.authorize !== 'function') return { ok: false, reason: 'grant-source-unavailable' };

    const auth = authSource.authorize({
      scope: live.scope,
      record: live.record ?? clientRecord,
      clientId: live.clientId ?? clientId,
      deviceId: effectiveDeviceId,
      action,
      impacts: impacts ?? [],
      aliases: contextAction !== null && !ACTION_IMPACTS[contextAction] ? [contextAction] : [],
      contextAction: ACTION_IMPACTS[contextAction] ? contextAction : null,
    });
    if (auth.ok !== true) return { ok: false, reason: auth.reason };
    return { ok: true, grant: auth.grant, targetDeviceId: effectiveDeviceId };
    };
    return checkLive;
  }

  let ctxRef = null;
  const context = (row, body, scope, client, clientRecord, identity, operation, clientId = null, liveAuthorize = null, highImpact = null, discoveryEpoch = null) => (ctxRef = {
    action: row.action,
    params: isPlainObject(body.params) ? body.params : {},
    // 请求体里的 `client` 只保留展示字段（name/pid/display kind）——不得用于权限或人机守卫。
    client,
    // F1：验证后的身份（effective kind / actor / capabilities）；权限策略只读这里。
    identity,
    capabilities: identity.capabilities,
    // 令牌记录（`/client/register` 时定死）：只用来取 `agent` 身份，不是第二份作用域。
    clientRecord: clientRecord ?? null,
    // 验证后的登记主体编号（root 为 null）：只用于幂等缓存/审计隔离，不是授权判据。
    clientId: Number.isInteger(clientId) ? clientId : null,
    // 活体复核在途发现回填用的是"发起请求的那次注册"纪元，不是可复用的 clientId。
    discoveryEpoch: typeof discoveryEpoch === 'string' ? discoveryEpoch : null,
    scope,
    services,
    bindings,
    now,
    // 可信注册表活体查询：待执行/长等待操作在每次实际写或暂停前复核令牌生命周期。
    liveAuthorize,
    /**
     * 控制类动作的活体授权/审计可用性预检（不直接提交硬件驱动）：
     * 供调试服务在连接/控制/复位前确认令牌与审计；每次实际硬件提交仍由各自适配器边界负责。
     */
    verifyLiveAuthorization: async (request = {}) => {
      const checkLive = makeLiveCheck(scope, clientRecord, clientId, liveAuthorize, request);
      const before = checkLive();
      if (!before.ok) return before;
      const auditProbe = await ensureAuditWritable(services);
      if (auditProbe !== true) return { ok: false, reason: 'audit-unavailable' };
      return checkLive();
    },
    /**
     * 硬件驱动提交的唯一必经入口：审计 → 镜像 I/O（固定已验证字节）→ 资源锁内新鲜物理枚举
     * （实际端点/稳定设备/代次/绑定归属）→ 实时令牌/授权复核 → 同步调用驱动提交。
     * 不接受无 finalSubmit 的普通回退：生产路径缺少 finalSubmit 一律 fail-closed。
     */
    beforeHardware: async (request = {}, options = null) => {
      const hwStage = stageForHardwareAction(request?.action);
      const finalSubmit = typeof options?.finalSubmit === 'function' ? options.finalSubmit : null;
      if (finalSubmit === null) return { ok: false, reason: 'final-submit-required', stage: hwStage };
      const checkLive = makeLiveCheck(scope, clientRecord, clientId, liveAuthorize, request);
      const before = checkLive();
      if (!before.ok) return { ...before, stage: before.stage ?? hwStage };
      const auditProbe = await ensureAuditWritable(services);
      if (auditProbe !== true) return { ok: false, reason: 'audit-unavailable', stage: hwStage };
      // 先完成镜像 I/O 并固定已核验字节，再进入资源锁做新鲜物理枚举与授权复核；
      // 临界区内禁止任何文件/审计 await，避免换板发生在物理枚举之后。
      const { sessionId = null, expected = null, checkImage = null } = request ?? {};
      if (typeof checkImage === 'function') {
        const img = await checkImage();
        if (img?.ok !== true) return { ok: false, reason: img?.reason ?? 'firmware-mismatch', stage: hwStage };
      }
      const runCritical = async () => {
        if (sessionId !== null) {
          const phys = await checkPhysicalSerialBinding(services, scope, sessionId, expected, { strict: true });
          if (!phys.ok) return { ok: false, reason: phys.reason, stage: hwStage };
          // PR-1b TOCTOU 复核：在资源锁内、finalSubmit 之前再次确认目标物理设备未处于人工接管状态。
          const hwCtx = { capabilities: identity.capabilities, services, scope };
          const hwTakeover = findAgentTakeoverConflict(hwCtx, sessionTakeoverTarget(hwCtx, sessionId, {
            targetDeviceId: phys.targetDeviceId ?? expected?.targetDeviceId ?? request?.deviceId ?? null,
            stableId: phys.physicalStableId ?? expected?.stableId ?? null,
            path: expected?.endpoint ?? null,
          }));
          if (hwTakeover !== null) {
            return {
              ok: false,
              code: 'device/busy',
              reason: 'session-taken-over',
              conflictDetails: hwTakeover.details,
              stage: hwStage,
            };
          }
        }
        const after = checkLive();
        if (!after.ok) return { ...after, stage: after.stage ?? hwStage };
        // 从 after 核验到 finalSubmit() 调用之间没有任何 await；驱动必须在同一同步段内直接启动/调用。
        const submitted = finalSubmit(after);
        return { ...after, finalResult: submitted };
      };
      return options?.skipLock === true
        ? runCritical()
        : withSerialPhysicalLock(services, scope, expected?.sessionId ?? sessionId, runCritical);
    },
    // F2：每个动作（含内部动作）都拿得到同一个取消上下文，不再是"处理器读 ctx.signal、
    // 上下文却没这个字段"的占位状态。
    operationId: operation.id,
    // 零人工审批：Host 自动判定的有效期/撤权记录（按主体隔离，仅内存，重启即失效）。
    // 请求体里的 grantRef / approved / full 等自报字段不进入判定。
    controlAuthorizer: authorizer,
    controlPolicy: {
      authorizer,
      revoked: () => authorizer?.isRevoked?.(scope, clientRecord, clientId) === true,
    },
    signal: operation.signal,
    deadlineAt: operation.deadlineAt,
    cancelRequested: () => operation.cancelRequested === true,
    recordAuthorization: (patch) => {
      if (typeof operation.setAuthorization === 'function') operation.setAuthorization(patch);
    },
    recordBinding: (patch) => {
      if (typeof operation.setBinding === 'function') operation.setBinding(patch);
    },
  });

  /**
   * 一次动作：鉴权 → 参数 → 处理器 → 结果。
   *
   * 顺序是硬要求：**先验令牌**（401 优先于参数错——没有令牌的调用方不该从错误文案里读出参数规则），
   * 再验参数，再派发。作用域只在这里现取一次（K6）。
   *
   * `options.token` 来自 `clientTokenOf(req)`（`/rpc` 取请求头、`/events` 取 `?token=`），是
   * **只提取不校验**的原始串；这里不缓存它，也不把解析结果存到任何模块级变量上。
   *
   * `registry` 决定这次查哪张登记表：公开的 41 个动作（`dispatch`）或 Host 内部动作
   * （`dispatchInternal`）。两条路共用同一套令牌/参数/作用域/信封，不各自实现一遍。
   */
  async function runRequest(body, options = {}, registry, { internal = false } = {}) {
    const source = options !== null && typeof options === 'object' ? options : {};
    const { token } = source;
    const rawRequest = isPlainObject(body) ? body : {};
    const client = isPlainObject(rawRequest.client) ? rawRequest.client : {};

    // ① 令牌先于一切（含参数）：没有令牌的调用方不该从错误文案里读出参数规则。
    //    这里只做**形状**判断（§4.1：43 字符 base64url），真正的解析在第 ⑤ 步、只做一次。
    if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) {
      return failure('host/unauthorized', 'token is missing, unknown, or revoked');
    }

    // ② `client` 声明只用于分类（§4.1），但取值不对仍是参数错。
    if (!CLIENT_KINDS.includes(client.kind)) {
      return failure(VALIDATION_FAILED_CODE, `client.kind 必须是 ${CLIENT_KINDS.join(' / ')} 之一`);
    }

    // ③ 41 个之外的请求是主机侧的问题，不是参数错。
    const row = typeof rawRequest.action === 'string' ? registry.get(rawRequest.action) : undefined;
    if (row === undefined) {
      return failure(INTERNAL, `${internal === true ? '未知内部动作' : '未知动作'} ${String(rawRequest.action)}`);
    }

    // ③a owner 2026-12-22：工具/RPC 的 `project`（映射为 projectKey 提示）若是已注册项目的源文件夹
    //     路径，统一在任何校验/授权/处理器之前解析成项目键；非路径/未命中保持原值。解析失败原样
    //     继续走既有授权，绝不放宽令牌作用域。
    // 活体复核必须复用同一份解析后的提示；若沿用 rawRequest 的源码目录提示，
    // 第 ⑤ 步解析后授过的请求会被活体复核误判为授权失效（选择缓存丢弃/换板漏检）。
    // 解析放在令牌形状/客户端/动作校验之后，保持原有拒绝顺序。
    const request = await resolveProjectHints(rawRequest, services);
    // 任一写/暂停前活体核验都从可信注册表现取令牌生命周期，绝不复用旧 ctx 快照。
    const liveAuthorize = () => {
      try {
        return clientRegistry.authorize(token, hintOf(request.params));
      } catch {
        return null;
      }
    };

    // ④ 参数形状：只有一个码（B1）。Δ1 的级别白名单在这里，所以 `level:'session'` 先报形状错，
    //    不会被越权码盖住（"显式拒绝"与"级别不对"是两件事，壳要能分开排查）。
    const problem = parseParams(row, request.params);
    if (problem !== null) return validationFailure(problem);

    // ⑤ 作用域**只在这一次现取**（K6）：带着（已验过形状的）提示问唯一授权点，它的返回值既是
    //    鉴权判定结果、也原样交给服务方法。提示与绑定值冲突在这里一次性判成
    //    `session/scope-required`；没有第二次解析，也不由动作层另拼 `{level, projectKey}`。
    let authorized;
    try {
      authorized = clientRegistry.authorize(token, hintOf(request.params));
    } catch (error) {
      return authorizeFailure(error);
    }
    const { scope, record, clientId, discoveryEpoch } = authorized ?? {};
    if (scope === null || typeof scope !== 'object') {
      return failure('host/unauthorized', 'token is missing, unknown, or revoked');
    }

    // ⑤a F1：有效身份只由验证后的令牌/登记记录决定；项目令牌伪报 shell 不会变成人类。
    const identity = resolveClientIdentity({ scope, record, claimedKind: client.kind });
    if (identity === null) {
      return failure('host/unauthorized', 'token identity is not valid for the requested client kind');
    }

    // ⑤b mcp 调用收紧（§5.4.3）：必须项目级令牌，且 params.projectKey 提示存在并与绑定值一致。
    // 判据用验证后的能力（mcpProjectHint），不用 body.client.kind；root/global 令牌或缺提示一律越权。
    if (identity.capabilities.mcpProjectHint === true) {
      const hintedProject = hintOf(request.params).projectKey;
      if (scope.level !== 'project' || typeof hintedProject !== 'string' || hintedProject.trim() !== scope.projectKey) {
        return failure(
          SCOPE_REQUIRED_CODE,
          'mcp requests require a project-scoped token and a matching params.projectKey hint',
        );
      }
    }

    // ⑤c G4：高影响操作（烧录/擦除/复位、调试控制/连接）执行前确认审计可持久化；
    // 写盘失败必须拒绝新操作，不能先动硬件再补审计。
    const highImpact = highImpactActionOf(request.action, request.params);
    if (highImpact !== null) {
      const auditProbe = ensureAuditWritable(services);
      const auditReady = typeof auditProbe?.then === 'function' ? await auditProbe : auditProbe;
      if (!auditReady) {
        return failure(INTERNAL, '审计存储不可用，已拒绝高影响操作', {
          details: { reason: 'audit-unavailable', action: request.action },
        });
      }
    }

    // ⑥ 处理器：缺席不假装成功；抛出来的才是主机内部异常。
    //
    // 处理器返回的失败信封已经过 `serviceErrorCode()` 那一层包装（服务码如实透出），原样交回；
    // 一个**抛出去**的异常说明连结果都没拼出来，按 `host/internal` 报（500），不冒充领域失败。
    if (row.run === null) return unwired(row.action);

    // ⑥-更新门：安装/回滚租约期间拒绝新的写控制/烧录/调试/采集动作；在途旧操作结算后才允许更新开始。
    let updateGateToken = null;
    const releaseUpdateGate = () => {
      if (updateGateToken === null) return;
      const token = updateGateToken;
      updateGateToken = null;
      if (updateActivity !== null) endHostHardwareOperation(updateActivity, token);
    };
    if (updateActivity !== null && isUpdateBlockedAction(row.action, request.params)) {
      let gate;
      try {
        gate = beginHostHardwareOperation(updateActivity, row.action);
      } catch {
        gate = { allowed: false, reason: 'update-lease-unavailable' };
      }
      if (gate.allowed !== true) {
        return failure('device/busy', '更新进行中，硬件操作已延后', {
          details: { reason: gate.reason ?? 'update-in-progress', action: row.action },
        });
      }
      updateGateToken = gate.token;
    }

    // ⑥a F2：操作登记 + 统一期限/取消信号。
    //
    // 登记排在鉴权、参数、作用域之后：同请求号的重试也必须重新过令牌/参数/作用域，
    // 不能拿一个旧请求号跳过任何一道。同一请求号只登记一次（进行中或已知终态）：
    // 参数摘要/归属不同 → 拒绝；仍在跑 → 回进行中；已终态 → 原结果重放，绝不重跑。
    const operationId = typeof source.operationId === 'string' && source.operationId !== ''
      ? source.operationId
      : null;
    if (operationId !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(operationId)) {
      return validationFailure('operationId 必须是不透明标识符（不含路径与空白）');
    }
    const operationMeta = operationMetaOf({
      action: row.action,
      params: request.params,
      scope,
      identity,
      services,
      requestId: operationId,
    });
    const began = operationRegistry.begin({
      id: operationId,
      owner: operationOwnerOf(scope, identity),
      digest: operationId === null ? null : operationDigest(request.action, request.params),
      action: row.action,
      deadlineAt: operationDeadlineOf(source.deadlineAt, now, request.params),
      externalSignal: source.signal ?? null,
      policy: operationPolicyOf(row.action),
      meta: operationMeta.meta,
    });
    if (began.kind === OPERATION_BEGIN.MISMATCH) {
      releaseUpdateGate();
      return failure(
        OPERATION_MISMATCH_CODE,
        `operation ${operationId ?? ''} was already used with different parameters or by another caller`,
        { details: { operationId, reason: 'operation-mismatch' } },
      );
    }
    if (began.kind === OPERATION_BEGIN.IN_PROGRESS) {
      releaseUpdateGate();
      return failure(
        OPERATION_IN_PROGRESS_CODE,
        `operation ${operationId ?? ''} is still in progress`,
        { details: { operationId, reason: 'operation-in-progress' } },
      );
    }
    if (began.kind === OPERATION_BEGIN.REPLAY) {
      releaseUpdateGate();
      if (began.oversize === true) {
        return failure(
          OPERATION_RESULT_UNAVAILABLE_CODE,
          `operation ${operationId ?? ''} finished, but its result is too large to replay`,
        );
      }
      return began.result;
    }
    const operation = began.operation;
    if (typeof operation.setPhase === 'function') operation.setPhase('executing');

    // ⑦ 处理器执行 + 单一终态：取消/期限只在处理器没成功时覆盖结果（见 `finalResultOf`）。
    let result;
    let releaseControl;
    let ctx;
    try {
      if (isUpdateBlockedAction(row.action, request.params) && services.bench?.reserveControl) {
        releaseControl = services.bench.reserveControl(row.action, request.params);
      }
      ctx = context(row, request, scope, client, record, identity, operation, clientId, liveAuthorize, highImpact,
        discoveryEpoch ?? null);
      result = releaseControl === null
        ? failure('device/busy', 'Bench binding change in progress')
        : await row.run(ctx);
      if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        result = failure(INTERNAL, `动作 ${row.action} 的处理器没有给出结果信封`);
      }
    } catch (error) {
      result = failure(INTERNAL, operationErrorMessage(error));
    } finally {
      releaseControl?.();
      releaseUpdateGate();
    }
    const finalResult = finalResultOf(operation, result);
    if (releaseControl !== undefined && ctx && !LEGACY_POLLS.has(row.action)) {
      await auditLegacyControl(ctx, finalResult);
    }
    // G4：烧录/调试 Operation 的对外结果带唯一 Host operationId（已自带则不覆盖）。
    const withOperationIdentity = (row.action === ACTION_NAMES.SERIAL[4] || DEBUG_BOUND.has(row.action))
      && finalResult !== null && typeof finalResult === 'object'
      && typeof finalResult.operationId !== 'string'
      ? { ...finalResult, operationId: operation.id }
      : finalResult;
    operation.settle(withOperationIdentity);
    return withOperationIdentity;
  }

  /** 公开动作面：登记表恰好是 `protocol.js` 的 41 个名字。 */
  function dispatch(body, options = {}) {
    return runRequest(body, options, rows);
  }

  /**
   * Host 内部动作面（批次 1A）：`devices.*` / `runs.*`。
   *
   * 不在 `/rpc`、不在 MCP、不计入 41；仅供主机内部/脱机夹具经同一分派管线调用。
   */
  function dispatchInternal(body, options = {}) {
    return runRequest(body, options, INTERNAL_BOUND, { internal: true });
  }

  /**
   * 壳专用能力面（阶段 4）：`host-server` 的 `/rpc` 只对能力声明里 `entries: ['shell']`
   * 且 `action: null` 的名字走这条路。公开 41 个动作与 `dispatchInternal()` 都不经过它。
   */
  function dispatchShell(body, options = {}) {
    return runRequest(body, options, shellRows, { internal: true });
  }

  /**
   * 五工具动作面（v2.0）：`debug.session` / `debug.inspect` / `debug.control` /
   * `debug.trace` / `debug.experiment`。
   *
   * 与 `dispatchShell` 同形：选择这条路只决定登记表，授权仍由 `runRequest` 统一执行。
   * 公开 41 动作与 `dispatchInternal()` 都不经过它。
   */
  function dispatchDebug(body, options = {}) {
    return runRequest(body, options, DEBUG_BOUND, { internal: true });
  }

  /** Optional logic analyzer action surface; same runRequest authorization pipeline. */
  function dispatchLogic(body, options = {}) {
    return runRequest(body, options, LOGIC_BOUND, { internal: true });
  }

  /**
   * Optional power module action surface (power_session / power_control /
   * power_read / power_events). Same pipeline and authorization as debug.
   */
  function dispatchPower(body, options = {}) {
    return runRequest(body, options, POWER_BOUND, { internal: true });
  }

  return {
    dispatch,
    clientRegistry,
    controlAuthorizer: authorizer,
    dispatchInternal,
    dispatchShell,
    dispatchDebug,
    dispatchLogic,
    /** 名字是否属于可选 logic 动作面（`/rpc` 与 `/mcp/logic` 用它选路；不是授权判据）。 */
    handlesLogic: (action) => typeof action === 'string' && LOGIC_BOUND.has(action),
    logicActions: () => [...LOGIC_BOUND.keys()],
    dispatchPower,
    /** 名字是否属于五工具动作面（`/rpc` 与 `/mcp` 用它选路；不是授权判据）。 */
    handlesDebug: (action) => typeof action === 'string' && DEBUG_BOUND.has(action),
    /** 可选低功耗分析仪动作面（独立 power MCP 模块使用；不是授权判据）。 */
    handlesPower: (action) => typeof action === 'string' && POWER_BOUND.has(action),
    powerActions: () => [...POWER_BOUND.keys()],
    /** 五工具动作名（阅读顺序 = 工具顺序）。 */
    debugActions: () => [...DEBUG_BOUND.keys()],
    /** 名字是否属于壳专用能力面（`/rpc` 用它选择分派口；不是授权判据）。 */
    handlesShell: (action) => typeof action === 'string' && shellRows.has(action),
    /** 壳专用能力名（阅读顺序 = 驱动声明顺序）。 */
    shellActions: () => [...shellRows.keys()],
    /** 登记表（41 个名字，阅读顺序 = `protocol.js` 的那个顺序）。 */
    actions: () => [...rows.keys()],
    /** 参数表（与 §4.4 一一对应的那张冻结表，同一个引用）。 */
    params: () => ACTION_PARAMS,
    actionFor: (action) => (rows.has(action) ? ACTION_PARAMS[action] : undefined),
    handlerFor: (action) => rows.get(action)?.run ?? undefined,
    /** 内部动作名（不在公开动作表里；MCP 面看不到）。 */
    internalActions: () => [...INTERNAL_BOUND.keys()],
    internalParams: () => INTERNAL_ACTION_PARAMS,
    internalActionFor: (action) => (INTERNAL_BOUND.has(action) ? INTERNAL_ACTION_PARAMS[action] : undefined),
    /** F2 诊断：进行中/保留终态/仍然挂着的计时器与外部信号监听（取消后应回零）。 */
    operationStats: (options) => operationRegistry.stats(options),
    /** G4：按 operationId 读取 Operation 投影（字段/阶段/四轴结果）。 */
    operationOf: (operationId) => (typeof operationRegistry.operationOf === 'function'
      ? operationRegistry.operationOf(operationId)
      : null),
  };
}

/**
 * 提示只从 `params.scope` 的 `level`/`projectKey` 与 `params.projectKey` 取（存在时）；
 * 它只作比对提示：形状（含 Δ1 的级别白名单）由参数表判，与绑定值的冲突由 `authorize()` 判。
 *
 * `params.projectKey` 的空串 / 纯空白**不是**"要另一个项目"，按"没给"处理（§4.4 E v4-D：
 * 日志清理的三形状同义），否则一句无心的 `''` 会被授权点读成越权。非字符串到不了这里——
 * 参数表先拒；形状判据仍只有那一处。
 */
function hintOf(params) {
  if (!isPlainObject(params)) return {};
  const scope = isPlainObject(params.scope) ? params.scope : {};
  const hint = {};
  if (scope.level !== undefined) hint.level = scope.level;
  if (scope.projectKey !== undefined) hint.projectKey = scope.projectKey;
  const projectKey = typeof params.projectKey === 'string' && params.projectKey.trim() !== ''
    ? params.projectKey
    : undefined;
  return {
    ...Object.keys(hint).length === 0 ? {} : { scope: hint },
    ...projectKey === undefined ? {} : { projectKey },
  };
}
