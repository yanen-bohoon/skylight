/**
 * Phase 2A grant：绑定项目/设备/动作/影响/范围/有效期；签发 CLI 只写隔离根。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateGrant,
  isCleanupGrant,
  loadGrants,
  normalizeGrant,
  readGrantsFile,
} from '../host/debug-grants.js';
import { createDebugApprovals } from '../host/debug-approvals.js';

const T0 = 1_760_000_000_000;
const GRANT_CLI = fileURLToPath(new URL('../scripts/debug-five/grant.mjs', import.meta.url));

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
    [['cleanup', 'resume'], ['control']],
    [['cleanup'], ['control', 'capture']],
  ]) {
    const grant = normalizeGrant({ ...base, actions, impact }).grant;
    assert.equal(isCleanupGrant(grant), false, JSON.stringify({ actions, impact }));
  }
  // 其他授权的通用影响语义保持不变（普通 resume 仍可用 all 覆盖 control）。
  const resume = normalizeGrant({ ...base, id: 'r', actions: ['resume'], impact: ['all'] }).grant;
  assert.equal(isCleanupGrant(resume), false);
  assert.equal(evaluateGrant(resume, {
    projectKey: 'p', deviceId: base.deviceId, action: 'resume', impact: 'control', now: T0,
  }).ok, true);
});

test('debug.approval rejects wide cleanup grants at issuance; other grants keep generic impact semantics', async () => {
  const home = await mkdtemp(join(tmpdir(), 'skylight-approvals-'));
  const records = [];
  const approvals = createDebugApprovals({
    home, now: () => T0, audit: { record: async row => { records.push(row); } },
  });
  const ctx = grant => ({
    params: { projectKey: 'p', decision: 'approve', grant },
    identity: { root: true, kind: 'shell', actor: 'human' },
    client: { pid: 1 },
  });
  const base = {
    id: 'clean', projectKey: 'p', deviceId: 'esp32s3:CC:68:C7:8D:B4:0C',
    actions: ['cleanup'], expiresAt: T0 + 60_000,
  };
  try {
    for (const impact of [['all'], ['capture', 'control']]) {
      const result = await approvals.decide(ctx({ ...base, id: 'clean-' + impact.join('-'), impact }));
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, 'invalid_argument');
    }
    assert.deepEqual(approvals.grants(), []);
    const multi = await approvals.decide(ctx({
      ...base, id: 'clean-multi', actions: ['cleanup', 'resume'], impact: ['control'],
    }));
    assert.equal(multi.ok, false, JSON.stringify(multi));
    const exact = await approvals.decide(ctx({ ...base, impact: ['control'] }));
    assert.equal(exact.ok, true, JSON.stringify(exact));
    assert.equal(isCleanupGrant(exact.value.grant), true);
    const resume = await approvals.decide(ctx({
      id: 'resume-all', projectKey: 'p', deviceId: 'esp32s3:CC:68:C7:8D:B4:0C',
      actions: ['resume'], impact: ['all'], expiresAt: T0 + 60_000,
    }));
    assert.equal(resume.ok, true, JSON.stringify(resume));
    assert.deepEqual(approvals.grants().map(grant => grant.id).sort(), ['clean', 'resume-all']);
    const blocked = records.filter(row => row.outcome === 'blocked');
    assert.equal(blocked.length, 3);
    assert.ok(blocked.every(row => row.details.grantResult === 'invalid-approval'));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('debug.approval usable grants exclude legacy multi-action cleanup records; raw record stays revocable and audited', async () => {
  const home = await mkdtemp(join(tmpdir(), 'skylight-approvals-legacy-'));
  const records = [];
  const file = join(home, 'debug-approvals.json');
  const base = {
    projectKey: 'p', deviceId: 'esp32s3:CC:68:C7:8D:B4:0C', scope: 'device',
    issuedAt: T0, expiresAt: T0 + 60_000,
  };
  const legacy = { ...base, id: 'clean', actions: ['cleanup', 'capture'], impact: ['all'] };
  const wideSingle = { ...base, id: 'clean-wide', actions: ['cleanup'], impact: ['all'] };
  const exact = { ...base, id: 'clean-exact', actions: ['cleanup'], impact: ['control'] };
  const ordinary = { ...base, id: 'capture-all', actions: ['capture'], impact: ['all'] };
  writeFileSync(file, JSON.stringify([legacy, wideSingle, exact, ordinary]) + '\n');
  const approvals = createDebugApprovals({
    home, now: () => T0, audit: { record: async row => { records.push(row); } },
  });
  try {
    assert.deepEqual(approvals.grants().map(grant => grant.id).sort(), ['capture-all', 'clean-exact']);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map(grant => grant.id).sort(),
      ['capture-all', 'clean', 'clean-exact', 'clean-wide']);
    const revoked = await approvals.decide({
      params: { projectKey: 'p', decision: 'revoke', grant: { id: 'clean' } },
      identity: { root: true, kind: 'shell', actor: 'human' },
      client: { pid: 1 },
    });
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    assert.equal(revoked.value.revoked, 'clean');
    const row = records.find(record => record.action === 'debug.approval' && record.details.grantResult === 'revoked');
    assert.equal(row.details.grantId, 'clean');
    assert.equal(row.details.actions, 'cleanup,capture');
    assert.equal(row.details.impact, 'all');
    assert.ok(!JSON.parse(readFileSync(file, 'utf8')).some(grant => grant.id === 'clean'));
    assert.deepEqual(approvals.grants().map(grant => grant.id).sort(), ['capture-all', 'clean-exact']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('grant CLI: issue/list/revoke in an isolated home; loadGrants reads the file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'skylight-grants-'));
  const env = { ...process.env, SKYLIGHT_HOME: home };
  const run = (args) => spawnSync(process.execPath, [GRANT_CLI, ...args], {
    encoding: 'utf8', env, timeout: 10_000,
  });
  try {
    const issued = run(['issue', '--home', home, '--project', 'p', '--device', 'd', '--actions', 'capture,halt', '--id', 'g-cli', '--ttl-ms', '60000']);
    assert.equal(issued.status, 0, issued.stderr);
    const issueBody = JSON.parse(issued.stdout);
    assert.equal(issueBody.ok, true);
    assert.equal(issueBody.grant.id, 'g-cli');
    assert.deepEqual(readGrantsFile(home).map((grant) => grant.id), ['g-cli']);
    assert.deepEqual(loadGrants({ env }).map((grant) => grant.id), ['g-cli']);
    const listed = run(['list', '--home', home]);
    assert.equal(listed.status, 0);
    assert.equal(JSON.parse(listed.stdout).grants.length, 1);
    const revoked = run(['revoke', '--home', home, '--id', 'g-cli']);
    assert.equal(revoked.status, 0);
    assert.deepEqual(readGrantsFile(home), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
