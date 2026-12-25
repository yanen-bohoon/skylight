/**
 * One definition of "which project does this belong to".
 *
 * The SSH half is project-scoped: a profile, a session, an archive record and a
 * host-key change all carry a project key, and a caller only sees records from
 * its own scope. Before this module the rule was written three times — once as
 * a strict validator in the profile store, once as a lenient resolver in the
 * profile service — and the session registry had no rule at all, which is how a
 * session opened in one project stayed visible from every other.
 *
 * This module owns the vocabulary. Callers keep their own error types: the
 * profile store and the bootstrap service wrap `projectKeyProblem` in their own
 * error, the profile service resolves with a fallback. All three used to carry
 * their own copy of the rule — with three different sets of checks.
 */

/**
 * Everything that did not declare a project lands here, never in "all".
 *
 * 名字与值按契约 §3.6 写死：旧值 `io-workbench-default` 的落盘痕迹（日志目录名
 * `a9ddcf91ce0131e2`、SSH 四份档案里的 projectKey）由 `app/migrate.mjs` 一次性搬过来。
 */
export const UNCATEGORIZED_PROJECT_KEY = 'uncategorized';

export const MAX_PROJECT_KEY_LENGTH = 512;

/**
 * A project key becomes an object key in the persisted profile document, so
 * these are refused rather than escaped.
 */
const RESERVED_PROJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Why `value` is not a usable project key, or null when it is.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function projectKeyProblem(value) {
  if (typeof value !== 'string') return 'projectKey must be a non-empty string';
  const trimmed = value.trim();
  if (trimmed.length === 0) return 'projectKey must be a non-empty string';
  if (trimmed.length > MAX_PROJECT_KEY_LENGTH) return 'projectKey is too long';
  if (RESERVED_PROJECT_KEYS.has(trimmed)) return 'projectKey is not allowed';
  return null;
}

/**
 * MCP 入口的 project 判据：在通用项目键规则之上，禁止把 `uncategorized` 当作显式项目。
 *
 * `uncategorized` 只是非 MCP（CLI/旧客户端）缺省时的兼容落点，不是可以点名进入的项目；
 * MCP 调用必须给出真实工作区键，否则会读写默认桶。这里按 trim 后逐字精确匹配，大小写
 * 变体仍是另一个项目键；`projectKeyProblem` 本身不改，CLI 默认回退继续可用。
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function mcpProjectKeyProblem(value) {
  const problem = projectKeyProblem(value);
  if (problem !== null) return problem;
  if (value.trim() === UNCATEGORIZED_PROJECT_KEY) return 'projectKey is not allowed';
  return null;
}

/**
 * The scope a caller acts in.
 *
 * D9：缺省/空白/`uncategorized` 不再被静默归一成「默认项目」。新会话/新设备等
 * 入口必须显式给出真实项目键（非 MCP 与 MCP 同一口径）；`uncategorized` 只允许
 * 由旧档案读取方显式传 `fallback` 时保留，供一次性迁移读取。
 *
 * @param {unknown} value
 * @param {string} [fallback] 仅旧档案读取方显式传入的兼容落点
 * @returns {string}
 */
export function resolveProjectKey(value, fallback = undefined) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new TypeError('projectKey must be a non-empty string');
  }
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed === UNCATEGORIZED_PROJECT_KEY) {
    // 新入口（未传 fallback）一律拒绝；旧档案读取方显式带 fallback 时把它当迁移源读取。
    if (fallback === undefined || fallback === null) {
      throw new TypeError('projectKey uncategorized is only a one-time migration source');
    }
    const fallbackProblem = projectKeyProblem(fallback);
    if (fallbackProblem !== null) throw new TypeError(fallbackProblem);
    return fallback.trim();
  }
  if (trimmed.length === 0) {
    if (fallback === undefined || fallback === null) {
      throw new TypeError('projectKey must be explicitly provided');
    }
    const fallbackProblem = projectKeyProblem(fallback);
    if (fallbackProblem !== null) throw new TypeError(fallbackProblem);
    return fallback.trim();
  }
  const problem = projectKeyProblem(trimmed);
  if (problem !== null) throw new TypeError(problem);
  return trimmed;
}

/**
 * Does a record scoped to `entryScope` belong to a caller in `callerScope`?
 *
 * Both sides resolve first, so a record stored without a key and a caller
 * without a key meet in the default project instead of matching everything.
 *
 * @param {unknown} entryScope
 * @param {unknown} callerScope
 * @returns {boolean}
 */
export function scopeAllows(entryScope, callerScope) {
  // 旧档案/旧会话可能没有 projectKey：读取兼容把它归在 uncategorized 读取桶；新调用方
  // 仍必须显式给项目键，不会因此看见别人的项目。
  return resolveProjectKey(entryScope, UNCATEGORIZED_PROJECT_KEY)
    === resolveProjectKey(callerScope, UNCATEGORIZED_PROJECT_KEY);
}

/**
 * How much a caller may see. The same three levels apply to every record kind —
 * devices, sessions, archives, history — so one setting moves the whole chain.
 *
 * - `global`  — no filter. Every project and every session.
 * - `project` — the caller's workspace, derived from its Session `cwd`.
 * - `session` — only what the caller's own DSH Session created.
 */
export const SCOPE_LEVELS = Object.freeze(['global', 'project', 'session']);

export const DEFAULT_SCOPE_LEVEL = 'project';

/** An unknown level is the default, never the widest. */
export function normalizeScopeLevel(value) {
  return SCOPE_LEVELS.includes(value) ? value : DEFAULT_SCOPE_LEVEL;
}

/**
 * A caller's visibility, resolved so no field can widen it by accident.
 *
 * @param {{ level?: unknown, projectKey?: unknown, dshSessionId?: unknown }} [options]
 * @returns {Readonly<{ level: string, projectKey: string, dshSessionId: string | null }>}
 */
export function resolveScope({ level, projectKey, dshSessionId, fallback } = {}) {
  const session = typeof dshSessionId === 'string' && dshSessionId.trim() !== ''
    ? dshSessionId.trim()
    : null;
  const normalizedLevel = normalizeScopeLevel(level);
  // D9：project 作用域必须显式项目键；global/session 不是新会话落点，保留内部占位
  // （已解析的 GLOBAL_SCOPE 必须能原样再进 resolveScope），外部显式真实项目键也须合法。
  const resolvedKey = normalizedLevel === 'project'
    ? resolveProjectKey(projectKey, fallback)
    : (typeof projectKey === 'string' && projectKey.trim() !== ''
      && projectKey.trim() !== UNCATEGORIZED_PROJECT_KEY
      ? resolveProjectKey(projectKey)
      : UNCATEGORIZED_PROJECT_KEY);
  return Object.freeze({
    level: normalizedLevel,
    projectKey: resolvedKey,
    dshSessionId: session,
  });
}

/**
 * The one "every project" scope. Host-internal bookkeeping writes it out at the
 * call site, so an omission cannot read as "all projects" and there is exactly
 * one spelling of the intent.
 */
export const GLOBAL_SCOPE = resolveScope({ level: 'global' });

/**
 * The scope a session lookup runs in, or a `TypeError`.
 *
 * Omitting a scope used to mean "no filter"; that is the shape that reads as
 * "every project" at exactly the call sites nobody re-reads. Host-internal
 * callers that really mean every project pass `GLOBAL_SCOPE`.
 *
 * @param {unknown} scope
 * @returns {Readonly<{ level: string, projectKey: string, dshSessionId: string | null }>}
 */
export function requireScope(scope) {
  if (scope === null || typeof scope !== 'object' || typeof scope.level !== 'string') {
    throw new TypeError(
      "session lookups need a scope descriptor; pass GLOBAL_SCOPE (resolveScope({ level: 'global' })) to look across projects",
    );
  }
  return scope;
}

/**
 * Does a record belong to the caller's scope?
 *
 * `global` answers yes without looking at the record. `session` requires an
 * identified caller: an absent session id never matches, because "this caller
 * did not say" must not mean "show everything".
 *
 * @param {{ projectKey?: unknown, dshSessionId?: unknown } | null} entry
 * @param {{ level?: unknown, projectKey?: unknown, dshSessionId?: unknown } | null} scope
 * @returns {boolean}
 */
export function entryVisible(entry, scope) {
  if (scope === null || scope === undefined) return true;
  const resolved = resolveScope(scope);
  if (resolved.level === 'global') return true;
  if (resolved.level === 'session') {
    if (resolved.dshSessionId === null) return false;
    const owner = entry !== null && typeof entry === 'object' ? entry.dshSessionId : undefined;
    return typeof owner === 'string' && owner !== '' && owner === resolved.dshSessionId;
  }
  return scopeAllows(entry === null || typeof entry !== 'object' ? undefined : entry.projectKey, resolved.projectKey);
}
