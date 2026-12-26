/**
 * Host 侧动作自动判定的规范化与有效期/撤权记录（L1）。
 *
 * 零人工审批：不读环境 grant、不读隔离根 grant 文件、不读人工审批台账，也不接受
 * 请求体里自称已批准或自报 agent/项目字段。可信判据只有 Host 自己登记的令牌作用域、
 * 真实目标设备绑定、动作影响、有效期与撤权记录；外部软件点选「允许」没有签名票据
 * 到达 Host 时，不能由此证明外部授权（见 test/external-authority-boundary.test.mjs）。
 *
 * `normalizeGrant` / `evaluateGrant` 保留为 Host 自动判定的数据形态与核对原语，
 * 供动作层与五工具层复用；`findGrant`、`loadGrants`、`readGrantsFile`、
 * `writeGrantsFile` 与 grant CLI 不再是授权来源。
 *
 * 历史上签发的 debug-grants.json / debug-approvals.json 与审计文件不被清理或改写。
 */

import { GRANT_IMPACTS, GRANT_SCOPES } from './host-policy.js';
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

