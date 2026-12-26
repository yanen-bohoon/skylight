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
 * The scope a caller acts in. An absent or empty key is *not* "all projects":
 * it falls back to the default project, so omitting the key can never widen
 * what the caller sees.
 *
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function resolveProjectKey(value, fallback = UNCATEGORIZED_PROJECT_KEY) {
  // Absent means "this caller did not say", which is the default project.
  // A wrong *type* is a bug, not an absence: silently defaulting it would
  // change the caller's scope without telling anyone.
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new TypeError('projectKey must be a non-empty string');
  }
  const source = typeof value === 'string' && value.trim().length > 0 ? value : fallback;
  const problem = projectKeyProblem(source);
  if (problem !== null) throw new TypeError(problem);
  return source.trim();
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
  return resolveProjectKey(entryScope) === resolveProjectKey(callerScope);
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
export function resolveScope({ level, projectKey, dshSessionId } = {}) {
  const session = typeof dshSessionId === 'string' && dshSessionId.trim() !== ''
    ? dshSessionId.trim()
    : null;
  return Object.freeze({
    level: normalizeScopeLevel(level),
    projectKey: resolveProjectKey(projectKey),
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
