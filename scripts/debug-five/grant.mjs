#!/usr/bin/env node
/**
 * 受控 grant 管理入口（Phase 2A）：只写隔离 SKYLIGHT_HOME 下的 debug-grants.json。
 *
 * 这不是第二套授权：令牌仍决定调用主体/项目；这里只是让本地管理员为某个
 * 项目+设备+动作+影响+有效期签发一条 grant。MCP/CLI 请求里的 grantRef 只能引用
 * 这里（或 SKYLIGHT_DEBUG_GRANTS）已经存在的记录，自称批准无效。
 *
 * 重要边界：这只是**离线/隔离开发验证**用的配置签发脚本，不是正式 F1 人机审批或
 * 审计撤销入口；正式 F1 审批/撤销需另行设计。活动 Host 在每次干预前重新读取隔离根
 * 文件，因此 revoke 在**下一次干预前**生效（无需重启），但文件本身就是唯一事实源。
 *
 * 用法：
 *   node scripts/debug-five/grant.mjs issue --home <隔离目录> --project demo \
 *     --device esp32s3:CC:68:C7:8D:B4:0C --actions capture,halt --impact capture,control \
 *     --ttl-ms 600000
 *   node scripts/debug-five/grant.mjs list --home <隔离目录>
 *   node scripts/debug-five/grant.mjs revoke --home <隔离目录> --id grant-...
 */

import { randomBytes } from 'node:crypto';
import { isolatedDebugHomeProblem } from '../../host/debug-gate.js';
import {
  GRANT_IMPACTS,
  normalizeGrant,
  readGrantsFile,
  writeGrantsFile,
} from '../../host/debug-grants.js';

function flag(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const command = process.argv[2] ?? '';
const home = flag('--home') ?? process.env.SKYLIGHT_HOME ?? null;
if (home === null) fail('需要 --home <隔离目录> 或 SKYLIGHT_HOME');
const homeProblem = isolatedDebugHomeProblem(home, process.env);
if (homeProblem !== null) fail(`拒绝使用该 home：${homeProblem}`);

if (command === 'list') {
  const grants = readGrantsFile(home);
  process.stdout.write(`${JSON.stringify({ ok: true, home, grants }, null, 2)}\n`);
  process.exit(0);
}

if (command === 'revoke') {
  const id = flag('--id');
  if (id === null) fail('revoke 需要 --id');
  const before = readGrantsFile(home);
  const after = before.filter((grant) => grant.id !== id);
  if (after.length === before.length) fail(`没有 grant ${id}`, 1);
  writeGrantsFile(home, after);
  process.stdout.write(`${JSON.stringify({ ok: true, revoked: id, remaining: after.length })}\n`);
  process.exit(0);
}

if (command === 'issue') {
  const project = flag('--project');
  const device = flag('--device');
  const actionsRaw = flag('--actions');
  const impactRaw = flag('--impact');
  const scope = flag('--scope', 'device');
  const ttlRaw = flag('--ttl-ms', '600000');
  const expiresRaw = flag('--expires-at');
  if (project === null || device === null || actionsRaw === null) {
    fail('issue 需要 --project/--device/--actions');
  }
  const now = Date.now();
  const ttl = Number(ttlRaw);
  const expiresAt = expiresRaw === null ? now + (Number.isFinite(ttl) && ttl > 0 ? ttl : 600_000) : Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) fail('expiresAt/ttl 必须是未来时间');
  const actions = actionsRaw.split(',').map((item) => item.trim()).filter(Boolean);
  // 缺省影响显式绑定为 all（不是省略字段）：evaluateGrant 永远拿到已规范化的绑定。
  const impact = (impactRaw === null ? 'all' : impactRaw).split(',').map((item) => item.trim()).filter(Boolean);
  if (impact.length === 0 || impact.some((item) => !GRANT_IMPACTS.includes(item) && item !== 'all')) {
    fail(`impact 必须是 ${GRANT_IMPACTS.join('/')} 或 all`);
  }
  const id = flag('--id') ?? `grant-${randomBytes(6).toString('hex')}`;
  const grant = {
    id,
    projectKey: project,
    deviceId: device,
    actions,
    impact,
    scope,
    issuedAt: now,
    expiresAt,
  };
  const normalized = normalizeGrant(grant);
  if (!normalized.ok) fail(`grant 无效：${normalized.reason}`);
  const existing = readGrantsFile(home).filter((item) => item.id !== id);
  const written = writeGrantsFile(home, [...existing, normalized.grant]);
  process.stdout.write(`${JSON.stringify({ ok: true, ...written, grant: normalized.grant }, null, 2)}\n`);
  process.exit(0);
}

fail('用法：grant.mjs issue|list|revoke ...');
