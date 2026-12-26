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
 * 旧数据迁移源：仅 `app/migrate.mjs` P5 迁移器把旧 `uncategorized` 记录显式归位或标待归属，
 * 运行期任何写入/新会话都不得落到这个键。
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
 * `uncategorized` 不是可进入或新建会话的项目桶；所有入口（含 CLI）都必须给出真实项目键。
 * 这里按 trim 后逐字精确匹配，大小写变体仍是另一个项目键。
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
 * 入口必须显式给出真实项目键（非 MCP 与 MCP 同一口径）；`uncategorized` 与 `fallback`
 * 兼容参数已按 D9 一次性移除。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function resolveProjectKey(value) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new TypeError('projectKey must be a non-empty string');
  }
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed === UNCATEGORIZED_PROJECT_KEY) {
    throw new TypeError('projectKey uncategorized is not an active project');
  }
  if (trimmed.length === 0) {
    throw new TypeError('projectKey must be explicitly provided');
  }
  const problem = projectKeyProblem(trimmed);
  if (problem !== null) throw new TypeError(problem);
  return trimmed;
}

/**
 * Does a record scoped to `entryScope` belong to a caller in `callerScope`?
 *
 * 记录与调用方都必须带显式真实项目键；缺省不再落兼容桶，而是不匹配。
 */
export function scopeAllows(entryScope, callerScope) {
  try {
    return resolveProjectKey(entryScope) === resolveProjectKey(callerScope);
  } catch {
    return false;
  }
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
 * @returns {Readonly<{ level: string, projectKey: string | null, dshSessionId: string | null }>}
 */
export function resolveScope({ level, projectKey, dshSessionId } = {}) {
  const session = typeof dshSessionId === 'string' && dshSessionId.trim() !== ''
    ? dshSessionId.trim()
    : null;
  const normalizedLevel = normalizeScopeLevel(level);
  // D9：project 作用域必须显式真实项目键；global 只用内部占位（不可作为会话落点或记录归属），
  // session 级只按 dshSessionId 过滤，projectKey 为 null，不落 uncategorized。
  const explicitKey = typeof projectKey === 'string' ? projectKey.trim() : '';
  const resolvedKey = normalizedLevel === 'project'
    ? resolveProjectKey(projectKey)
    : (explicitKey !== '' && explicitKey !== UNCATEGORIZED_PROJECT_KEY ? resolveProjectKey(explicitKey) : null);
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
