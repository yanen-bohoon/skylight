// F1 管理入口只由开启调试门的组合根装配。开发 grant 文件和环境变量不参与生产授权。
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { isCleanupGrant, normalizeGrant } from './debug-grants.js';
import { targetDeviceIdProblem } from './devsession-contract.js';

const DEBUG_ACTIONS = new Set(['connect', 'cleanup', 'open', 'capture', 'halt', 'resume', 'reset', 'step',
  'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment']);
/** G4：烧录危险动作也可经同一人类审批台账签发 grant（绑定项目+目标设备+动作+影响+有效期）。 */
const FLASH_ACTIONS = new Set(['flash', 'erase', 'reset']);
const actions = new Set([...DEBUG_ACTIONS, ...FLASH_ACTIONS]);
const DEBUG_DEVICE_PATTERN = /^esp32s3:[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;

export function createDebugApprovals({ home, audit, now }) {
  const file = join(home, 'debug-approvals.json');
  let busy = false;
  function read() {
    let rows;
    try {
      rows = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return rows.map(row => {
      const result = normalizeGrant(row);
      if (!result.ok) throw new Error('invalid approval');
      return result.grant;
    });
  }
  function save(rows) {
    const temp = file + '.tmp';
    writeFileSync(temp, JSON.stringify(rows) + '\n', { mode: 0o600 });
    renameSync(temp, file);
  }
  const failure = code => ({ ok: false, error: { code, message: '调试审批未完成，请核对授权与主机审计' } });
  async function decide(ctx) {
    const { grant: raw, decision, projectKey } = ctx.params;
    const human = ctx.identity.root && ctx.identity.kind === 'shell' && ctx.identity.actor === 'human';
    const record = (outcome, grantResult, grant) => audit.record({
      client: { kind: ctx.identity.kind, pid: ctx.client.pid > 0 && Number.isInteger(ctx.client.pid) ? ctx.client.pid : process.pid },
      sessionType: 'device', sessionId: 'debug.approval', project: projectKey,
      action: 'debug.approval', outcome, details: {
        grantId: grant.id, grantResult, deviceId: grant.deviceId, actions: grant.actions?.join(','),
        impact: grant.impact?.join(','), scope: grant.scope, expiresAt: grant.expiresAt, maxPauseMs: grant.maxPauseMs,
      },
    });
    if (!human) {
      await record('blocked', 'human-required', { id: raw?.id });
      return failure('host/unauthorized');
    }
    if (busy) return failure('busy');
    busy = true;
    try {
      const rows = read();
      const existing = rows.find(row => row.id === raw?.id && row.projectKey === projectKey);
      if (decision === 'revoke' && existing) {
        save(rows.filter(row => row !== existing));
        await record('succeeded', 'revoked', existing);
        return { ok: true, value: { revoked: existing.id } };
      }
      const { grant } = normalizeGrant({ ...raw, issuedAt: now() });
      const deviceValid = grant
        ? (grant.actions.every(action => FLASH_ACTIONS.has(action))
          ? targetDeviceIdProblem(grant.deviceId) === null
          : DEBUG_DEVICE_PATTERN.test(grant.deviceId))
        : false;
      if (decision !== 'approve' || !grant || grant.projectKey !== projectKey
          || grant.id.length > 256 || grant.actions.some(action => !actions.has(action))
          || grant.expiresAt <= now() || rows.some(row => row.id === grant.id)
          || !deviceValid
          || (grant.actions.includes('cleanup') && !isCleanupGrant(grant))) {
        await record('blocked', 'invalid-approval', { id: raw?.id });
        return failure('invalid_argument');
      }
      // 人类决定先落审计，再发布授权。撤销相反，先失效再等审计。
      await record('succeeded', 'approved', grant);
      try {
        save([...rows.filter(row => row.expiresAt >= now()), grant]);
      } catch {
        await record('failed', 'approval-not-persisted', grant);
        return failure('host/internal');
      }
      return { ok: true, value: { grant } };
    } catch {
      return failure('host/internal');
    } finally {
      busy = false;
    }
  }
  function grants() {
    // 原始记录仍由 read()/decide() 保留用于查询、撤销与审计；返回可用授权时排除
    // 旧版签出的含 cleanup 非专用记录，避免其作为普通 grantRef 发起采集。
    try {
      return read().filter(grant => !grant.actions.includes('cleanup') || isCleanupGrant(grant));
    } catch { return []; }
  }
  return { decide, grants };
}
