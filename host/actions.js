/**
 * 动作面（§4.4 的 39 个动作）：`action 名 → 参数表 + 处理器`，一共一张登记表。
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
  PROTOCOL_VERSION,
  SCOPE_REQUIRED_CODE,
  TIMEOUTS,
  VALIDATION_FAILED_CODE,
} from './protocol.js';
import {
  isSafeLogSegment,
  logSessionBaseName,
  MAX_LOG_READ_BYTES,
} from './log-archive.js';
import {
  errorDetails,
  errorMessage,
  failure,
  operationErrorMessage,
  serviceErrorCode,
  sessionStats,
} from './operation-result.js';
import { resolveProjectKey } from './project-scope.js';
import { parseSerialOpenOptions } from './serial-open-options.js';
import { decodeWriteData } from './write-data.js';

/** Δ1：`host.status` / `sessions.list` 的提示级别只接受这两个（§4.4 B、§9.2 Δ1）。 */
export const HINT_SCOPE_LEVELS = Object.freeze(['global', 'project']);

/** 这 39 个之外、或处理器缺席时的主机侧失败（不是参数错，不是越权）。 */
const INTERNAL = 'host/internal';

/** §4.4 F：`main` 的 `profileServiceErrorCode()` 用同一根粗前缀（陷阱一）。 */
const SSH_PROFILE_ERROR_PREFIXES = Object.freeze(['ssh/']);

/** 授权点只可能给这两种码：令牌不对（`host/unauthorized`）与越权（`session/scope-required`）。 */
const AUTHORIZE_ERROR_PREFIXES = Object.freeze(['host/unauthorized', SCOPE_REQUIRED_CODE]);

/* ─────────────────────────── 参数表的小工具 ─────────────────────────── */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const nonEmptyString = (value, label) => (
  typeof value === 'string' && value.trim() !== '' ? null : `${label} 必须是非空字符串`
);

const optionalString = (value, label) => (value === undefined || typeof value === 'string' ? null : `${label} 必须是字符串`);

const optionalNonEmptyString = (value, label) => (
  value === undefined || (typeof value === 'string' && value.trim() !== '') ? null : `${label} 必须是非空字符串`
);

const optionalInteger = (value, label) => (value === undefined || Number.isInteger(value) ? null : `${label} 必须是整数`);

const optionalBoolean = (value, label) => (value === undefined || typeof value === 'boolean' ? null : `${label} 必须是布尔值`);

const requiredString = (value, label) => (typeof value === 'string' ? null : `${label} 必须是字符串`);

const sessionIdProblem = (value) => nonEmptyString(value, 'sessionId');

const profileIdProblem = (value) => nonEmptyString(value, 'profileId');

/**
 * `serial.write` / `ssh.write` 共用的写入表：`data` 的解码走 `decodeWriteData`（一个词表，不另写一套）。
 *
 * `encoding` 不行、或 `data` 不是这个编码能解的字符串，都在参数层就是 `session/validation-failed`。
 */
const writeParams = () => ({
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  data: (p) => {
    const decoded = decodeWriteData({ data: p?.data, encoding: p?.encoding });
    return decoded.ok ? null : decoded.message;
  },
  encoding: (p) => {
    if (p?.encoding === undefined || p.encoding === null) return null;
    if (typeof p.encoding !== 'string') return 'encoding 必须是字符串';
    // 词表只认这四种（`host/write-data.js` 的解码器就是这一份）。
    return ['utf8', 'hex', 'ascii', 'base64'].includes(p.encoding.toLowerCase())
      ? null
      : "encoding 必须是 'utf8' | 'hex' | 'ascii' | 'base64'";
  },
});

/** 1–500 的整数（`ssh.profiles.audit` / `ssh.hostkey.changes` 的 `limit`，`main` 的原边界）。 */
const optionalLimitProblem = (value) => (
  value === undefined || (Number.isInteger(value) && value >= 1 && value <= 500)
    ? null
    : 'limit 必须是 1–500 的整数'
);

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

/** §4.4 F：`main` 的 `profileServiceErrorCode()` —— 一处 fallback，粗前缀放行所有 `ssh/*`。 */
const profileFailure = (error) => failure(
  serviceErrorCode(error, 'ssh/profile-operation-failed', SSH_PROFILE_ERROR_PREFIXES),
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

/**
 * `logs.*` / `ssh.profiles.*` 的项目键：项目级令牌只能用绑定项目；root（壳）可指定，
 * 缺省（含空串/纯空白）落 `uncategorized`，**永不为 global**（§4.4 E `logs.prune`）。
 *
 * 与令牌冲突的提示早在 `authorize()` 就被拒成 `session/scope-required`，这里只取值。
 */
const projectKeyOf = (ctx) => (ctx.scope.level === 'project' ? ctx.scope.projectKey : resolveProjectKey(ctx.params?.projectKey));

/** 档案类动作交给服务的参数（与 `main` 的 `profileProjectKey(payload)` 同口径）。 */
function profileValues(ctx) {
  const values = { projectKey: projectKeyOf(ctx) };
  for (const name of ['profileId', 'password', 'limit']) {
    if (ctx.params?.[name] === undefined) continue;
    values[name] = typeof ctx.params[name] === 'string' ? ctx.params[name].trim() : ctx.params[name];
  }
  if (ctx.params?.patch !== undefined) values.patch = ctx.params.patch;
  if (ctx.params?.profile !== undefined || ctx.params?.fields !== undefined) {
    values.profile = ctx.params.profile !== undefined ? ctx.params.profile : ctx.params.fields;
  }
  return values;
}

/* ─────────────────────────── 39 个动作的参数表 ─────────────────────────── */

/** `serial.open` 的每个字段都过同一套词汇表（`parseSerialOpenOptions`，一个字段都不改）。 */
const serialOpenProblem = (params) => {
  const parsed = parseSerialOpenOptions(params);
  return parsed.ok ? null : parsed.message;
};

/**
 * 冻结参数表：键即 §4.4 "参数"列的参数名，值是该行的校验（返回问题描述或 `null`）。
 *
 * 每个动作只写一份：`ACTION_PARAMS[action]` 就是分派器入口用的那一张，不另建副本。
 * 参数名拼写、必填/可选的界线都以这张表为准（C7 的表驱动测试逐行核对 §4.4）。
 */
const P_HOST_STATUS = {
  scope: (p) => hintProblem(p?.scope),
};
const P_HOST_SHUTDOWN = {
  reason: (p) => optionalString(p?.reason, 'reason'),
};
const P_HOST_WINDOW_SHOW = {};

const P_SESSIONS_LIST = {
  scope: (p) => hintProblem(p?.scope),
};
const P_SESSIONS_GET = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  include: (p) => (p?.include === undefined
    || (Array.isArray(p.include) && p.include.every((item) => item === 'stats'))
    ? null
    : "include 只能是 ['stats']"),
};
const P_SESSIONS_ACTIVATE = {
  sessionId: (p) => (p?.sessionId === null || typeof p?.sessionId === 'string'
    ? null
    : 'sessionId 必须是字符串或 null'),
};
const P_SESSIONS_RENAME = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  name: (p) => requiredString(p?.name, 'name'),
};
const P_SESSIONS_CLOSE = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
};
const P_SESSIONS_RETRY = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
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
  presencePolicy: () => serialOpenProblem,
  absenceTimeoutMs: () => serialOpenProblem,
  waitForDeviceMs: () => serialOpenProblem,
  reconnectDelaysMs: () => serialOpenProblem,
  autoReconnect: () => serialOpenProblem,
  maxLines: () => serialOpenProblem,
  maxBytes: () => serialOpenProblem,
  // §3.5：打开时的 `name` 可选，空串/纯空白 = 缺省（由主机填兜底名）。
  name: (p) => optionalString(p?.name, 'name'),
};
const P_SERIAL_WRITE = writeParams();
const P_SERIAL_READ = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  cursor: (p) => optionalInteger(p?.cursor, 'cursor'),
  maxBytes: (p) => optionalInteger(p?.maxBytes, 'maxBytes'),
  maxLines: (p) => optionalInteger(p?.maxLines, 'maxLines'),
  waitMs: (p) => (p?.waitMs === undefined
    || (Number.isInteger(p.waitMs) && p.waitMs >= 0 && p.waitMs <= TIMEOUTS.SERIAL_READ_WAIT_MAX_MS)
    ? null
    : `waitMs 必须是不超过 ${TIMEOUTS.SERIAL_READ_WAIT_MAX_MS} 的非负整数`),
};
const P_SERIAL_SNAPSHOT = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  maxLines: (p) => (p?.maxLines === undefined || (Number.isInteger(p.maxLines) && p.maxLines > 0)
    ? null
    : 'maxLines 必须是正整数'),
};
// 字段级契约是 `host/flash-tool.js` 的 `PARAMETERS`，动作层不复制一份（§4.4 C）。
const P_SERIAL_FLASH = {};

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
  name: (p) => optionalString(p?.name, 'name'),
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
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  command: (p) => requiredString(p?.command, 'command'),
  timeoutMs: (p) => optionalInteger(p?.timeoutMs, 'timeoutMs'),
  maxChars: (p) => optionalInteger(p?.maxChars, 'maxChars'),
  sentinel: (p) => (p?.sentinel === undefined || typeof p.sentinel === 'boolean' || typeof p.sentinel === 'string'
    ? null
    : 'sentinel 必须是布尔值或哨兵串'),
};
const P_SSH_SNAPSHOT = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  maxRows: (p) => optionalInteger(p?.maxRows, 'maxRows'),
  maxChars: (p) => optionalInteger(p?.maxChars, 'maxChars'),
};
const P_SSH_READ = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  // 按"键存在"判：缺省（含 undefined）就是没给，给了才看取值。
  mode: (p) => (p.mode === undefined || ['screen', 'transcript'].includes(p.mode)
    ? null
    : "mode 必须是 'screen' | 'transcript'"),
  limit: (p) => optionalInteger(p?.limit, 'limit'),
};
const P_SSH_WAIT = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  pattern: (p) => optionalString(p?.pattern, 'pattern'),
  timeoutMs: (p) => (p?.timeoutMs === undefined
    || (Number.isInteger(p.timeoutMs) && p.timeoutMs >= 0 && p.timeoutMs <= TIMEOUTS.SSH_WAIT_MAX_MS)
    ? null
    : `timeoutMs 必须是不超过 ${TIMEOUTS.SSH_WAIT_MAX_MS} 的非负整数`),
};
const P_SSH_INTERRUPT = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
};
const P_SSH_RESIZE = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
  cols: (p) => (Number.isInteger(p?.cols) && p.cols >= 1 && p.cols <= 1000 ? null : 'cols 必须是 1–1000 的整数'),
  rows: (p) => (Number.isInteger(p?.rows) && p.rows >= 1 && p.rows <= 1000 ? null : 'rows 必须是 1–1000 的整数'),
};

const P_LOGS_SESSIONS = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
};
const P_LOGS_READ = {
  sessionId: (p) => (isSafeLogSegment(p?.sessionId) ? null : 'sessionId 必须是不含路径分隔符的日志会话段'),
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
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
};
const P_LOGS_SETTINGS = {};
const P_SSH_ARCHIVE_GET = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
};
const P_SSH_ARCHIVE_NOW = {
  sessionId: (p) => sessionIdProblem(p?.sessionId),
};

// F 表：字段名照抄 `main:host/rpc.js` 的 validate*Payload。
const P_PORTS_LIST = {};
const P_SSH_PROFILES_LIST = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
};
const P_SSH_PROFILES_CREATE = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
  profile: (p) => (p?.profile === undefined || isPlainObject(p.profile) ? null : 'profile 必须是一个对象'),
  fields: (p) => (p?.fields === undefined || isPlainObject(p.fields) ? null : 'fields 必须是一个对象'),
};
const P_SSH_PROFILES_UPDATE = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
  profileId: (p) => profileIdProblem(p?.profileId),
  patch: (p) => (isPlainObject(p?.patch) ? null : 'patch 必须是一个对象'),
};
const P_SSH_PROFILES_DELETE = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
  profileId: (p) => profileIdProblem(p?.profileId),
};
const P_SSH_PROFILES_REPAIR = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
  profileId: (p) => profileIdProblem(p?.profileId),
  password: (p) => optionalString(p?.password, 'password'),
};
const P_SSH_PROFILES_ROTATE = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
  profileId: (p) => profileIdProblem(p?.profileId),
  password: (p) => optionalString(p?.password, 'password'),
};
const P_SSH_PROFILES_AUDIT = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
  profileId: (p) => (p?.profileId === undefined ? null : profileIdProblem(p.profileId)),
  limit: (p) => optionalLimitProblem(p?.limit),
};
const P_SSH_GUARD_GET = {};
const P_SSH_GUARD_SET = {
  enabled: (p) => {
    if (p?.enabled === undefined) return null;
    if (!isPlainObject(p.enabled)) return 'enabled 必须是一个对象';
    for (const cls of ['A', 'B', 'C', 'custom']) {
      if (p.enabled[cls] !== undefined && typeof p.enabled[cls] !== 'boolean') return `enabled.${cls} 必须是布尔值`;
    }
    return null;
  },
  custom: (p) => (p?.custom === undefined
    || (Array.isArray(p.custom) && p.custom.every((item) => typeof item === 'string' && item.trim() !== '' && item.length <= 200))
    ? null
    : 'custom 必须是不超过 200 字的非空字符串数组'),
};
const P_SSH_HOSTKEY_CHANGES = {
  projectKey: (p) => optionalNonEmptyString(p?.projectKey, 'projectKey'),
  profileId: (p) => (p?.profileId === undefined ? null : profileIdProblem(p.profileId)),
  limit: (p) => optionalLimitProblem(p?.limit),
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
  { P: P_HOST_SHUTDOWN, needsObject: true, run: null },
  { P: P_HOST_WINDOW_SHOW, needsObject: true, run: null },
];

const ROWS_SESSIONS = [
  { P: P_SESSIONS_LIST, needsObject: true, run: runSessionsList },
  { P: P_SESSIONS_GET, needsObject: true, run: runSessionsGet },
  { P: P_SESSIONS_ACTIVATE, needsObject: true, run: null },
  { P: P_SESSIONS_RENAME, needsObject: true, run: null },
  { P: P_SESSIONS_CLOSE, needsObject: true, run: null },
  { P: P_SESSIONS_RETRY, needsObject: true, run: null },
];

const ROWS_SERIAL = [
  { P: P_SERIAL_OPEN, needsObject: true, run: null },
  { P: P_SERIAL_WRITE, needsObject: true, run: null },
  { P: P_SERIAL_READ, needsObject: true, run: null },
  { P: P_SERIAL_SNAPSHOT, needsObject: true, run: null },
  { P: P_SERIAL_FLASH, needsObject: true, run: null },
];

const ROWS_SSH = [
  { P: P_SSH_OPEN, needsObject: true, run: null },
  { P: P_SSH_WRITE, needsObject: true, run: null },
  { P: P_SSH_EXEC, needsObject: true, run: null },
  { P: P_SSH_SNAPSHOT, needsObject: true, run: null },
  { P: P_SSH_READ, needsObject: true, run: null },
  { P: P_SSH_WAIT, needsObject: true, run: null },
  { P: P_SSH_INTERRUPT, needsObject: true, run: null },
  { P: P_SSH_RESIZE, needsObject: true, run: null },
];

const ROWS_LOGS = [
  { P: P_LOGS_SESSIONS, needsObject: true, run: runLogsSessions },
  { P: P_LOGS_READ, needsObject: true, run: null },
  { P: P_LOGS_PRUNE, needsObject: true, run: null },
  { P: P_LOGS_SETTINGS, needsObject: true, run: runLogsSettings },
  { P: P_SSH_ARCHIVE_GET, needsObject: true, run: null },
  { P: P_SSH_ARCHIVE_NOW, needsObject: true, run: null },
];

const ROWS_RETIRED = [
  { P: P_PORTS_LIST, needsObject: true, run: null },
  { P: P_SSH_PROFILES_LIST, needsObject: true, run: runProfilesList },
  { P: P_SSH_PROFILES_CREATE, needsObject: true, run: null },
  { P: P_SSH_PROFILES_UPDATE, needsObject: true, run: null },
  { P: P_SSH_PROFILES_DELETE, needsObject: true, run: null },
  { P: P_SSH_PROFILES_REPAIR, needsObject: true, run: null },
  { P: P_SSH_PROFILES_ROTATE, needsObject: true, run: null },
  { P: P_SSH_PROFILES_AUDIT, needsObject: true, run: null },
  { P: P_SSH_GUARD_GET, needsObject: true, run: null },
  { P: P_SSH_GUARD_SET, needsObject: true, run: null },
  { P: P_SSH_HOSTKEY_CHANGES, needsObject: true, run: null },
];

/**
 * 名字与行按族对齐：族名与 `ACTION_NAMES` 的键同名，族内按下标取。
 *
 * 一族里行数对不上就当场炸（模块加载期），不会等到线上某个动作悄悄落到隔壁的动作上。
 */
const BOUND = Object.entries({ HOST: ROWS_HOST, SESSIONS: ROWS_SESSIONS, SERIAL: ROWS_SERIAL, SSH: ROWS_SSH, LOGS: ROWS_LOGS, RETIRED: ROWS_RETIRED })
  .flatMap(([family, rows]) => {
    const names = ACTION_NAMES[family];
    if (!Array.isArray(names) || names.length !== rows.length) {
      throw new TypeError(`host/actions.js 的 ${family} 族有 ${rows?.length} 行，protocol.js 有 ${names?.length} 个动作`);
    }
    return rows.map((row, index) => ({ action: names[index], ...row }));
  });

if (BOUND.length !== ACTION_LIST.length) {
  throw new TypeError(`host/actions.js 的登记表有 ${BOUND.length} 行，protocol.js 有 ${ACTION_LIST.length} 个动作`);
}

/** 39 个动作的冻结参数表（`{ 动作名: 参数表 }`）。 */
export const ACTION_PARAMS = Object.freeze(Object.fromEntries(BOUND.map(({ action, P }) => [action, Object.freeze(P)])));

/* ─────────────────────────── 处理器 ─────────────────────────── */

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
function runHostStatus(ctx) {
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
      version: typeof reported?.version === 'string' ? reported.version : null,
      shell: {
        attached: reported?.shell?.attached === true,
        pid: Number.isInteger(reported?.shell?.pid) ? reported.shell.pid : null,
        windowOpen: reported?.shell?.windowOpen === true,
      },
    },
    sessions: Array.isArray(listed) ? listed : [],
  });
}

/** `sessions.list`（§4.4 B）：唯一数据源是 `listSessions({scope})`，动作层不筛数组。 */
function runSessionsList(ctx) {
  const service = ctx.services.sessions;
  if (service === null || typeof service?.listSessions !== 'function') {
    return failure('session/list-failed', '会话服务不可用');
  }
  const sessions = service.listSessions({ scope: ctx.scope });
  return ok({
    // 解析后真正用的键：项目级 = 绑定键，壳 global = null（不是"全机列表"的借口）。
    projectKey: ctx.scope.level === 'project' ? ctx.scope.projectKey : null,
    sessions: Array.isArray(sessions) ? sessions : [],
  });
}

/** `sessions.get`（§4.4 B）：投影取自 `listSessions({scope})`，`stats` 按需附上。 */
function runSessionsGet(ctx) {
  const { sessionId } = ctx.params;
  const projection = sessionProjection(ctx.services, sessionId, ctx.scope);
  if (projection === null) return failure('session/not-found', `没有会话 ${sessionId}`);
  const value = { session: projection };
  if (Array.isArray(ctx.params.include) && ctx.params.include.includes('stats')) {
    value.stats = sessionStats(sessionOf(ctx.services, sessionId, ctx.scope, projection.sessionType)) ?? {};
  }
  return ok(value);
}

/** `logs.sessions`（§4.4 E）：`archive.listSessions({projectKey})` 原样。 */
function runLogsSessions(ctx) {
  const archive = ctx.services.logs?.archive;
  if (archive === null || typeof archive?.listSessions !== 'function') {
    return failure('session/log-archive-unavailable', '日志归档不可用');
  }
  try {
    return ok({ sessions: archive.listSessions({ projectKey: projectKeyOf(ctx) }) });
  } catch (error) {
    return serviceFailure(error, 'session/log-read-failed');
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

/** `ssh.profiles.list`（§4.4 F，K2）：`{profiles, hostKeyChanges, hostKeyPolicy}` 原样。 */
function runProfilesList(ctx) {
  const service = ctx.services.profiles;
  if (service === null || typeof service?.list !== 'function') {
    return failure('ssh/profile-service-unavailable', 'SSH 档案服务不可用');
  }
  try {
    return ok(service.list(profileValues(ctx)));
  } catch (error) {
    return profileFailure(error);
  }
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
} = {}) {
  if (clientRegistry === null || typeof clientRegistry?.authorize !== 'function') {
    throw new TypeError('createActionDispatcher 需要 clientRegistry.authorize（唯一授权点）');
  }
  const rows = new Map(BOUND.map((row) => [row.action, row]));

  const context = (row, body, scope, client) => ({
    action: row.action,
    params: isPlainObject(body.params) ? body.params : {},
    client,
    scope,
    services,
    bindings,
    now,
  });

  /**
   * 一次动作：鉴权 → 参数 → 处理器 → 结果。
   *
   * 顺序是硬要求：**先验令牌**（401 优先于参数错——没有令牌的调用方不该从错误文案里读出参数规则），
   * 再验参数，再派发。作用域只在这里现取一次（K6）。
   *
   * `options.token` 来自 `clientTokenOf(req)`（`/rpc` 取请求头、`/events` 取 `?token=`），是
   * **只提取不校验**的原始串；这里不缓存它，也不把解析结果存到任何模块级变量上。
   */
  async function dispatch(body, { token } = {}) {
    const request = isPlainObject(body) ? body : {};
    const client = isPlainObject(request.client) ? request.client : {};

    // ① 作用域只现取一次（K6）：令牌是唯一来源，解析结果既作鉴权判定又原样交给服务。
    //    令牌先于一切参数（含 `client.kind`）：没有令牌的调用方不该从错误文案里读出参数规则。
    let scope;
    try {
      scope = clientRegistry.authorize(token, {}).scope;
    } catch (error) {
      return authorizeFailure(error);
    }
    if (scope === null || typeof scope !== 'object') {
      return failure('host/unauthorized', 'token is missing, unknown, or revoked');
    }

    // ② `client` 声明只用于分类（§4.1），但取值不对仍是参数错。
    if (!CLIENT_KINDS.includes(client.kind)) {
      return failure(VALIDATION_FAILED_CODE, `client.kind 必须是 ${CLIENT_KINDS.join(' / ')} 之一`);
    }

    // ② 39 个之外的请求是主机侧的问题，不是参数错。
    const row = typeof request.action === 'string' ? rows.get(request.action) : undefined;
    if (row === undefined) return failure(INTERNAL, `未知动作 ${String(request.action)}`);

    // ③ 参数形状：只有一个码（B1）。Δ1 的级别白名单在这里，所以 `level:'session'` 先报形状错，
    //    不会被下一步的越权码盖住（"显式拒绝"与"级别不对"是两件事，壳要能分开排查）。
    const problem = parseParams(row, request.params);
    if (problem !== null) return validationFailure(problem);

    // ④ 提示只是提示：与绑定值冲突才是越权。`authorize` 会再解析一次——
    //    那一条路径只在"提示真的带东西"时才走，普通请求一次都不多。
    const hint = hintOf(request.params);
    if (hint.scope !== undefined || hint.projectKey !== undefined) {
      try {
        clientRegistry.authorize(token, hint);
      } catch (error) {
        return authorizeFailure(error);
      }
    }

    // ⑤ 处理器：缺席不假装成功；抛出来的才是主机内部异常。
    //
    // 处理器返回的失败信封已经过 `serviceErrorCode()` 那一层包装（服务码如实透出），原样交回；
    // 一个**抛出去**的异常说明连结果都没拼出来，按 `host/internal` 报（500），不冒充领域失败。
    if (row.run === null) return unwired(row.action);
    try {
      const result = await row.run(context(row, request, scope, client));
      if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        return failure(INTERNAL, `动作 ${row.action} 的处理器没有给出结果信封`);
      }
      return result;
    } catch (error) {
      return failure(INTERNAL, operationErrorMessage(error));
    }
  }

  return {
    dispatch,
    /** 登记表（39 个名字，阅读顺序 = `protocol.js` 的那个顺序）。 */
    actions: () => [...rows.keys()],
    /** 参数表（与 §4.4 一一对应的那张冻结表，同一个引用）。 */
    params: () => ACTION_PARAMS,
    actionFor: (action) => (rows.has(action) ? ACTION_PARAMS[action] : undefined),
    handlerFor: (action) => rows.get(action)?.run ?? undefined,
  };
}

/**
 * 提示只从 `params.scope` 的 `level`/`projectKey` 与 `params.projectKey` 取（存在时）；
 * 它只作比对提示：形状（含 Δ1 的级别白名单）由参数表判，与绑定值的冲突由 `authorize()` 判。
 */
function hintOf(params) {
  if (!isPlainObject(params)) return {};
  const scope = isPlainObject(params.scope) ? params.scope : {};
  const hint = {};
  if (scope.level !== undefined) hint.level = scope.level;
  if (scope.projectKey !== undefined) hint.projectKey = scope.projectKey;
  return {
    ...Object.keys(hint).length === 0 ? {} : { scope: hint },
    ...params.projectKey === undefined ? {} : { projectKey: params.projectKey },
  };
}
