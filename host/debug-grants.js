/**
 * Debug 五工具的 grant 绑定与配置（L1）。
 *
 * v2.0 §2 要求授权绑定项目、设备、动作、影响、范围及有效期；本模块只做数据
 * 规范化/校验与隔离根里的受控配置文件读写，不是第二套身份或令牌系统：
 * 令牌仍由 client-registry 决定主体与项目，grant 只决定“这次动作能不能对该设备做”。
 *
 * 配置来源（优先级从高到低）：
 * 1. 显式传入的 `grants` 数组（测试/管理入口）；
 * 2. 环境变量 `SKYLIGHT_DEBUG_GRANTS`（JSON 数组）；
 * 3. 隔离 `SKYLIGHT_HOME` 下的 `debug-grants.json`（由 `scripts/debug-five/grant.mjs` 签发）。
 *
 * 不把“自称已批准”的请求字段当授权：只有这里的 grant 记录能通过。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEBUG_GRANTS_FILENAME = 'debug-grants.json';
export const GRANT_SCOPES = Object.freeze(['device']);
export const GRANT_IMPACTS = Object.freeze(['read', 'write', 'control', 'pause', 'reset', 'power', 'connect', 'capture', 'step', 'breakpoint', 'watchpoint', 'trace', 'experiment']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/**
 * 规范化一条 grant；失败返回原因字符串。
 * 必填：id/projectKey/deviceId/actions/impact/expiresAt。impact 必须显式绑定
 * （`all` 或 GRANT_IMPACTS 之一）；缺省/非法影响明确拒绝，不在评估时抛 TypeError。
 * `scope` 可选，默认 device。
 */
export function normalizeGrant(raw) {
  if (!isPlainObject(raw)) return { ok: false, reason: 'grant-shape' };
  const id = textOf(raw.id);
  const projectKey = textOf(raw.projectKey);
  const deviceId = textOf(raw.deviceId);
  if (id === null) return { ok: false, reason: 'grant-id' };
  if (projectKey === null) return { ok: false, reason: 'grant-project' };
  if (deviceId === null) return { ok: false, reason: 'grant-device' };
  if (!Array.isArray(raw.actions) || raw.actions.length === 0
    || raw.actions.some((action) => typeof action !== 'string' || action.trim() === '')) {
    return { ok: false, reason: 'grant-actions' };
  }
  if (!Number.isFinite(raw.expiresAt)) return { ok: false, reason: 'grant-expiry' };
  if (raw.impact === undefined || raw.impact === null) return { ok: false, reason: 'grant-impact-required' };
  if (!Array.isArray(raw.impact) || raw.impact.length === 0
    || raw.impact.some((item) => typeof item !== 'string' || item.trim() === '')) {
    return { ok: false, reason: 'grant-impact-invalid' };
  }
  const impact = [...new Set(raw.impact.map((item) => item.trim()))];
  if (impact.some((item) => item !== 'all' && !GRANT_IMPACTS.includes(item))) {
    return { ok: false, reason: 'grant-impact-invalid' };
  }
  const scope = raw.scope === undefined ? 'device' : raw.scope;
  if (!GRANT_SCOPES.includes(scope)) return { ok: false, reason: 'grant-scope' };
  const grant = {
    id,
    projectKey,
    deviceId,
    actions: [...new Set(raw.actions.map((action) => action.trim()))],
    impact,
    scope,
    expiresAt: raw.expiresAt,
    issuedAt: Number.isFinite(raw.issuedAt) ? raw.issuedAt : null,
  };
  if (Number.isFinite(raw.maxPauseMs)) grant.maxPauseMs = raw.maxPauseMs;
  return { ok: true, grant: Object.freeze(grant) };
}

export function normalizeGrants(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const normalized = normalizeGrant(raw);
    if (normalized.ok === true) out.push(normalized.grant);
  }
  return out;
}

/** 读取隔离根里的 grant 文件；文件不存在/损坏按空表处理（不抛）。 */
export function readGrantsFile(home) {
  const dir = textOf(home);
  if (dir === null) return [];
  const file = join(resolve(dir), DEBUG_GRANTS_FILENAME);
  if (!existsSync(file)) return [];
  try {
    return normalizeGrants(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
}

/** 写入隔离根里的 grant 文件（0600）；调用方必须已经确认 home 是隔离目录。 */
export function writeGrantsFile(home, grants) {
  const dir = textOf(home);
  if (dir === null) throw new TypeError('grant 文件需要隔离 home');
  const normalized = normalizeGrants(grants);
  const file = join(resolve(dir), DEBUG_GRANTS_FILENAME);
  writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return { file, count: normalized.length };
}

/** 从环境/隔离根加载 grant；显式 grants 数组优先。 */
export function loadGrants({ env = process.env, grants = null } = {}) {
  if (Array.isArray(grants)) return normalizeGrants(grants);
  const raw = textOf(env?.SKYLIGHT_DEBUG_GRANTS);
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return normalizeGrants(parsed);
    } catch {
      // 非法 JSON 不静默变成放行：返回空表，后续授权会以 grant-missing 拒绝。
      return [];
    }
  }
  return readGrantsFile(env?.SKYLIGHT_HOME);
}

/**
 * 判断一条 grant 是否覆盖本次动作。
 *
 * @param {object|null} grant
 * @param {{ projectKey: string, deviceId: string, action: string, impact?: string|null, now: number }} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function evaluateGrant(grant, { projectKey, deviceId, action, impact = null, now } = {}) {
  if (grant === null || grant === undefined || !isPlainObject(grant)) return { ok: false, reason: 'grant-missing' };
  if (grant.projectKey !== projectKey) return { ok: false, reason: 'grant-project-mismatch' };
  if (grant.deviceId !== deviceId) return { ok: false, reason: 'grant-device-mismatch' };
  if (!Array.isArray(grant.actions) || !grant.actions.includes(action)) return { ok: false, reason: 'grant-action-mismatch' };
  const impacts = Array.isArray(grant.impact) ? grant.impact : null;
  if (impacts === null || impacts.length === 0) return { ok: false, reason: 'grant-impact-missing' };
  if (impact !== null && impact !== undefined
    && !impacts.includes(impact) && !impacts.includes('all')) {
    return { ok: false, reason: 'grant-impact-mismatch' };
  }
  if (grant.scope !== 'device') return { ok: false, reason: 'grant-scope-mismatch' };
  if (!Number.isFinite(grant.expiresAt)) return { ok: false, reason: 'grant-expiry-missing' };
  if (!Number.isFinite(now)) return { ok: false, reason: 'grant-clock-invalid' };
  if (now > grant.expiresAt) return { ok: false, reason: 'grant-expired' };
  return { ok: true };
}

/**
 * 独立清理授权（`cleanupGrantRef`）的专用范围：归一化后动作恰为 [cleanup]，
 * 影响恰为 [control]。其他授权仍使用通用 evaluateGrant 语义。
 */
export function isCleanupGrant(grant) {
  return isPlainObject(grant)
    && Array.isArray(grant.actions) && grant.actions.length === 1 && grant.actions[0] === 'cleanup'
    && Array.isArray(grant.impact) && grant.impact.length === 1 && grant.impact[0] === 'control';
}

/** 按 id 找 grant；返回原始 grant 或 null。 */
export function findGrant(grants, grantRef) {
  const id = textOf(grantRef);
  if (id === null) return null;
  return grants.find((grant) => grant.id === id) ?? null;
}
