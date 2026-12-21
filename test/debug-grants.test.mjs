/**
 * Phase 2A grant：绑定项目/设备/动作/影响/范围/有效期；签发 CLI 只写隔离根。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateGrant,
  loadGrants,
  normalizeGrant,
  readGrantsFile,
} from '../host/debug-grants.js';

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
