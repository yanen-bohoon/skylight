/**
 * Host 自持的零人工审批撤权/有效期记录（L1）。
 *
 * 不是第二套身份或令牌系统：项目作用域仍只由 `ClientRegistry.scopeOf` 决定，
 * 目标设备仍由真实会话绑定决定，动作/影响由动作层与五工具层固定词表决定。
 * 这里只维护 Host 自己签发的短时自动授权条目与主动撤权（急停）：
 *
 * - 每次动作前由 `authorizeHostAction` 核对项目、设备、动作、影响与有效期；
 * - 令牌撤销（`ClientRegistry.revoke`）、项目范围注销、条目过期或主动撤权
 *   在下一次干预之前立即生效，绝不放宽跨项目权限；
 * - 不读取环境变量、grant 文件、人工审批台账，也不接受请求体自报批准字段。
 *
 * 记录只在内存里：主机重启即全部失效。
 */
import { evaluateGrant, normalizeGrant } from './debug-grants.js';
import { ACTION_IMPACTS, GRANT_IMPACTS } from './host-policy.js';

export const DEFAULT_ACTION_TTL_MS = 3_600_000;

export function createControlAuthorizer({ now = Date.now, ttlMs = DEFAULT_ACTION_TTL_MS } = {}) {
  const entries = new Map();
  const revoked = new Set();
  const listeners = new Set();
  const ownedHalts = new Map();
  const clock = () => (typeof now === 'function' ? now() : Date.now());
  const projectOf = (scope) => scope?.level === 'project' && typeof scope.projectKey === 'string'
    ? scope.projectKey
    : null;
  const subjectOf = (record, clientId) => record?.agent ?? record?.kind ?? (Number.isInteger(clientId) ? `client:${clientId}` : 'project-token');

  function keyOf(scope, record, clientId, deviceId) {
    const projectKey = projectOf(scope);
    if (projectKey === null) return null;
    return `${projectKey}|${subjectOf(record, clientId)}|${deviceId}`;
  }

  function isRevoked(scope, record, clientId) {
    const key = keyOf(scope, record, clientId, '*');
    if (key === null) return false;
    if (revoked.has(key)) return true;
    const projectKey = projectOf(scope);
    return projectKey !== null && revoked.has(`${projectKey}|*`);
  }

  function isExpired(scope, record, clientId, deviceId) {
    const key = keyOf(scope, record, clientId, deviceId);
    if (key === null) return false;
    const grant = entries.get(key);
    return grant !== undefined && clock() > grant.expiresAt;
  }

  /** 主动撤权/急停：按项目+主体（或整个项目）撤销全部在途自动授权。 */
  function revoke(scope, record = null, clientId = null) {
    const projectKey = projectOf(scope);
    if (projectKey === null) return 0;
    const prefix = record === null && clientId === null
      ? `${projectKey}|`
      : `${projectKey}|${subjectOf(record, clientId)}|`;
    let removed = 0;
    for (const key of [...entries.keys()]) {
      if (key.startsWith(prefix)) { entries.delete(key); removed += 1; }
    }
    revoked.add(`${projectKey}|${subjectOf(record, clientId)}|*`);
    if (record === null && clientId === null) revoked.add(`${projectKey}|*`);
    for (const listener of [...listeners]) {
      try { listener(scope); } catch { /* Revocation is already effective. */ }
    }
    return removed;
  }

  /** 每次动作前登记/复核一条 Host 自动授权；任何不匹配都返回结构化拒绝原因。 */
  function authorize({ scope, record = null, clientId = null, deviceId, action, impacts = [], aliases = [], contextAction = null }) {
    const projectKey = projectOf(scope);
    if (projectKey === null) return { ok: false, reason: 'token-scope-required' };
    if (isRevoked(scope, record, clientId)) return { ok: false, reason: 'authorization-revoked' };
    if (isExpired(scope, record, clientId, deviceId)) return { ok: false, reason: 'grant-expired' };
    const key = keyOf(scope, record, clientId, deviceId);
    if (key === null) return { ok: false, reason: 'binding-unavailable' };
    const nowMs = clock();
    const checks = impacts.length > 0 ? impacts : [null];
    // 动作与影响由 Host 固定映射；未知动作或自报扩张影响不默认放行。
    const allowedImpacts = ACTION_IMPACTS[contextAction ?? action];
    if (allowedImpacts === undefined) return { ok: false, reason: 'grant-action-mismatch' };
    if (checks.some((impact) => impact !== null
      && (!GRANT_IMPACTS.includes(impact) || !allowedImpacts.includes(impact)))) {
      return { ok: false, reason: 'grant-impact-mismatch' };
    }
    // 每次都按当前时间/当前撤销记录重新生成条目，不做"一次签发长期有效"的缓存。
    const normalized = normalizeGrant({
      id: `host:auto:${key}`,
      projectKey,
      deviceId,
      actions: [contextAction ?? action],
      impact: ['all'],
      scope: 'device',
      issuedAt: 0,
      expiresAt: nowMs + ttlMs,
    });
    if (normalized.ok !== true) return { ok: false, reason: normalized.reason };
    const grant = normalized.grant;
    for (const impact of checks) {
      const result = evaluateGrant(grant, { projectKey, deviceId, action: contextAction ?? action, impact, now: nowMs });
      if (result.ok !== true) return { ok: false, reason: result.reason };
    }
    entries.set(key, grant);
    return { ok: true, grant, impacts: checks };
  }

  /**
   * 本次 capture 明确暂停了原本运行的设备时登记的有限清理责任：
   * 仅允许恢复自己暂停的那一台设备，不授予任何读取/控制/扩权能力；
   * 发起者撤权或 TTL 到期都不剥夺“把设备恢复原状”的义务。
   */
  function registerOwnedHalt({ scope, record = null, clientId = null, deviceId }) {
    const projectKey = projectOf(scope);
    if (projectKey === null || typeof deviceId !== 'string' || deviceId === '') return null;
    const token = Object.freeze({
      projectKey,
      subject: subjectOf(record, clientId),
      deviceId,
      createdAt: clock(),
    });
    ownedHalts.set(`${projectKey}|${token.subject}|${deviceId}`, token);
    return token;
  }

  function hasOwnedHalt({ scope, record = null, clientId = null, deviceId }) {
    const projectKey = projectOf(scope);
    if (projectKey === null || typeof deviceId !== 'string' || deviceId === '') return false;
    const key = `${projectKey}|${subjectOf(record, clientId)}|${deviceId}`;
    return ownedHalts.has(key) || ownedHalts.has(`${projectKey}|*|${deviceId}`);
  }

  /** 明确释放本次暂停责任（恢复完成或确认归属丢失后）。 */
  function releaseOwnedHalt({ scope, record = null, clientId = null, deviceId } = {}) {
    const projectKey = projectOf(scope);
    if (projectKey === null) return false;
    const prefix = deviceId === undefined
      ? `${projectKey}|${subjectOf(record, clientId)}|`
      : `${projectKey}|${subjectOf(record, clientId)}|${deviceId}`;
    let removed = 0;
    for (const key of [...ownedHalts.keys()]) {
      if (key.startsWith(prefix)) { ownedHalts.delete(key); removed += 1; }
    }
    return removed > 0;
  }

  /** 已经显式撤销项目/主体授权时，不允许再新登记 owned-halt（不能靠清理责任绕过撤权）。 */
  function canRegisterOwnedHalt({ scope, record = null, clientId = null, deviceId }) {
    if (isRevoked(scope, record, clientId)) return false;
    const projectKey = projectOf(scope);
    if (projectKey === null || typeof deviceId !== 'string' || deviceId === '') return false;
    return true;
  }

  /** 只暴露计数供诊断，不暴露授权条目内容。 */
  function stats() {
    return { active: entries.size, revokedSubjects: revoked.size, ownedHalts: ownedHalts.size };
  }


  return {
    onRevoke(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    authorize, revoke, isRevoked, isExpired, stats,
    canRegisterOwnedHalt, registerOwnedHalt, hasOwnedHalt, releaseOwnedHalt,
  };
}
