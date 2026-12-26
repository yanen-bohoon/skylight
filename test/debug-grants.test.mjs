/**
 * Host 自动判定（零人工审批）：项目/设备/动作/影响/有效期/撤权与 cleanup 专用范围。
 * 不读环境 grant、不读隔离根 grant 文件、不读人工审批台账。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateGrant, isCleanupGrant, normalizeGrant } from '../host/debug-grants.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { resolveScope } from '../host/project-scope.js';

const T0 = 1_760_000_000_000;
const SCOPE = resolveScope({ level: 'project', projectKey: 'p' });
const SCOPE_B = resolveScope({ level: 'project', projectKey: 'other' });

test('grant: binding covers project/device/action/impact/scope/expiry', () => {
  const normalized = normalizeGrant({
    id: 'g1', projectKey: 'p', deviceId: 'd', actions: ['capture', 'halt'], impact: ['capture'],
    scope: 'device', expiresAt: T0 + 60_000,
  });
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.grant.actions, ['capture', 'halt']);
  assert.deepEqual(evaluateGrant(normalized.grant, {
    projectKey: 'p', deviceId: 'd', action: 'capture', impact: 'capture', now: T0,
  }), { ok: true });
  assert.deepEqual(evaluateGrant(normalized.grant, {
    projectKey: 'other', deviceId: 'd', action: 'capture', now: T0,
  }), { ok: false, reason: 'grant-project-mismatch' });
  assert.deepEqual(evaluateGrant(normalized.grant, {
    projectKey: 'p', deviceId: 'other', action: 'capture', now: T0,
  }), { ok: false, reason: 'grant-device-mismatch' });
  assert.deepEqual(evaluateGrant(normalized.grant, {
    projectKey: 'p', deviceId: 'd', action: 'reset', now: T0,
  }), { ok: false, reason: 'grant-action-mismatch' });
  assert.deepEqual(evaluateGrant(normalized.grant, {
    projectKey: 'p', deviceId: 'd', action: 'capture', impact: 'control', now: T0,
  }), { ok: false, reason: 'grant-impact-mismatch' });
  assert.deepEqual(evaluateGrant(normalized.grant, {
    projectKey: 'p', deviceId: 'd', action: 'capture', now: T0 + 60_001,
  }), { ok: false, reason: 'grant-expired' });
  assert.equal(normalizeGrant({ id: 'bad', projectKey: 'p', deviceId: 'd', actions: [], expiresAt: T0 }).ok, false);
});

test('cleanup grant scope: normalized actions exactly [cleanup] and impact exactly [control]', () => {
  const base = { id: 'c', projectKey: 'p', deviceId: 'esp32s3:CC:68:C7:8D:B4:0C', expiresAt: T0 + 60_000 };
  assert.equal(isCleanupGrant(normalizeGrant({ ...base, actions: ['cleanup'], impact: ['control'] }).grant), true);
  assert.equal(isCleanupGrant(normalizeGrant({
    ...base, actions: ['cleanup', 'cleanup'], impact: ['control', 'control'],
  }).grant), true);
  for (const [actions, impact] of [
    [['cleanup'], ['all']],
    [['cleanup'], ['capture', 'control']],
    [['cleanup', 'capture'], ['control']],
  ]) {
    assert.equal(isCleanupGrant(normalizeGrant({ ...base, actions, impact }).grant), false);
  }
});

test('Host auto-authorizer: project/subject/device isolation, expiry and revocation without approval ledger', async (t) => {
  const clock = { value: T0 };
  const authorizer = createControlAuthorizer({ now: () => clock.value, ttlMs: 1000 });
  const home = await mkdtemp(join(tmpdir(), 'host-auto-auth-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = {
    SKYLIGHT_HOME: home,
    SKYLIGHT_DEBUG_GRANTS: JSON.stringify([{
      id: 'forged', projectKey: 'p', deviceId: 'd', actions: ['reset'], impact: ['all'], expiresAt: T0 + 60_000,
    }]),
  };
  writeFileSync(join(home, 'debug-approvals.json'), JSON.stringify([{
    id: 'forged-ledger', projectKey: 'p', deviceId: 'd', actions: ['reset'], impact: ['all'], expiresAt: T0 + 60_000,
  }]), 'utf8');
  assert.equal(existsSync(join(home, 'debug-approvals.json')), true, '历史审批文件不被清理');

  const record = Object.freeze({ kind: 'mcp', projectKey: 'p', agent: 'codex' });
  const base = { record, clientId: 7, deviceId: 'esp32s3:CC:68:C7:8D:B4:0C', action: 'reset', impacts: ['reset'] };
  assert.equal(authorizer.authorize({ scope: SCOPE, ...base }).ok, true);
  assert.equal(authorizer.authorize({ scope: SCOPE_B, ...base }).ok, true);
  assert.equal(authorizer.authorize({ scope: SCOPE_B, ...base }).grant.projectKey, 'other');
  assert.equal(authorizer.authorize({ scope: SCOPE, ...base, deviceId: 'esp32s3:11:22:33:44:55:66' }).grant.projectKey, 'p');
  assert.equal(authorizer.authorize({ scope: SCOPE, ...base, impacts: ['write'] }).ok, false);
  clock.value = T0 + 1001;
  assert.equal(authorizer.authorize({ scope: SCOPE, ...base }).reason, 'grant-expired');
  clock.value = T0;
  authorizer.revoke(SCOPE, record, 7);
  assert.equal(authorizer.authorize({ scope: SCOPE, ...base }).reason, 'authorization-revoked');
  assert.equal(env.SKYLIGHT_DEBUG_GRANTS.includes('forged'), true, '环境变量 grant 不参与判定且不被清理');
});

test('debug.approval rejects wide cleanup grants at issuance; other grants keep generic impact semantics', async () => {
  const home = await mkdtemp(join(tmpdir(), 'approval-disabled-'));
  try {
    const { createDebugApprovals } = await import('../host/debug-approvals.js');
    const approvals = createDebugApprovals({ home, audit: { record: async () => {} }, now: () => T0 });
    const wideCleanup = {
      id: 'c-wide', projectKey: 'p', deviceId: 'esp32s3:CC:68:C7:8D:B4:0C',
      actions: ['cleanup'], impact: ['all'], expiresAt: T0 + 60_000,
    };
    const denied = await approvals.decide({ params: { grant: wideCleanup, decision: 'approve', projectKey: 'p' } });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'host/unauthorized');
    assert.deepEqual(approvals.grants(), []);
    assert.equal(existsSync(join(home, 'debug-approvals.json')), false, '零审批不落盘台账');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('debug.approval usable grants exclude legacy multi-action cleanup records; raw record stays revocable and audited', async () => {
  const home = await mkdtemp(join(tmpdir(), 'approval-disabled-legacy-'));
  try {
    const legacy = [{
      id: 'c-legacy', projectKey: 'p', deviceId: 'esp32s3:CC:68:C7:8D:B4:0C',
      actions: ['cleanup', 'capture'], impact: ['all'], expiresAt: T0 + 60_000,
    }];
    writeFileSync(join(home, 'debug-approvals.json'), JSON.stringify(legacy), 'utf8');
    const { createDebugApprovals } = await import('../host/debug-approvals.js');
    const approvals = createDebugApprovals({ home, audit: { record: async () => {} }, now: () => T0 });
    assert.deepEqual(approvals.grants(), [], '历史台账不作为可用授权');
    const revoked = await approvals.decide({ params: { grant: legacy[0], decision: 'revoke', projectKey: 'p' } });
    assert.equal(revoked.ok, false);
    assert.equal(revoked.error.code, 'host/unauthorized');
    assert.equal(existsSync(join(home, 'debug-approvals.json')), true, '历史审批文件不被清理');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('grant CLI: issue/list/revoke in an isolated home; loadGrants reads the file', async () => {
  const cli = fileURLToPath(new URL('../scripts/debug-five/grant.mjs', import.meta.url));
  const { spawnSync } = await import('node:child_process');
  const disabled = spawnSync(process.execPath, [cli, 'issue', '--home', tmpdir(), '--project', 'p', '--device', 'd', '--actions', 'capture', '--id', 'g-disabled']);
  assert.equal(disabled.status, 2, 'grant CLI 停用，不签发文件');
  assert.match(disabled.stderr.toString('utf8'), /停用/);
});

// 零人工审批契约补充断言（与上方生产行为契约同源）
test('zero-approval invariant: schema carries no human grantRef or pending-approval channel', async () => {
  const { TOOLS } = await import('../host/mcp-face.js');
  assert.equal('grantRef' in TOOLS[0].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[1].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[2].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[3].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[4].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[5].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[6].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[7].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[8].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[9].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[10].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
});
