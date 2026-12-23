// 返工 3 跨版本回归：旧版签出的 [cleanup,capture]+[all] 记录在新版不得作为普通 grantRef
// 或 cleanupGrantRef 使用；原始记录保留，撤销路径仍可用；普通 [capture]+[all] 仍成功。
// 复用 check.mjs 的假探针/回环 Host 驱动；仅临时加载 6adbf82 的 debug-approvals.js 签旧记录。
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TOOLS } from '../../../host/mcp-face.js';

const manifest = readFileSync(new URL('SHA256.txt', import.meta.url), 'utf8').trim().split(/\r?\n/);
for (const row of manifest) {
  const path = row.slice(66);
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
  assert.equal(digest, row.slice(0, 64), path);
}
console.log({ verified: manifest.length, tools: TOOLS.length, bytes: Buffer.byteLength(JSON.stringify(TOOLS)) });
const root = mkdtempSync(join(tmpdir(), 'a3-rework-'));
const runFile = join(root, 'driver.mjs');
const source = readFileSync(new URL('check.mjs', import.meta.url), 'utf8')
  .replaceAll('../../../', pathToFileURL(resolve('.')).href + '/');
const driver = source.slice(0, source.indexOf("  try {\n    if (phase === 'race')"))
  .replace("}[point];", "}[point] ?? (phase === 'cleanupPath' ? 'halt' : undefined);");
assert.ok(driver.endsWith('\n'));
const oldApprovals = execFileSync('git', ['show', '6adbf82:host/debug-approvals.js'], { encoding: 'utf8' });
const body = String.raw`
  const file = join(home, 'debug-approvals.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const cleanupUses = () => disk('host-audit').filter(row => row.details.grantId === 'clean'
    && row.details.grantResult === 'used' && row.details.stage === 'authorize-cleanup').length;
  const waitAudit = async predicate => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = disk('host-audit');
      if (rows.some(predicate)) return rows;
      await new Promise(done => setTimeout(done, 2));
    }
    return disk('host-audit');
  };
  try {
    if (phase === 'old') {
      check(await rpc('approve'));
      const issue = await rpc('approve', ROOT_TOKEN, 'shell', {
        ...grant, id: 'clean', actions: ['cleanup', 'capture'], impact: ['all'],
      });
      log({ actions: ['cleanup', 'capture'], impact: ['all'], issued: issue.ok, code: issue.error?.code,
        stored: read().map(row => row.id) });
      check(issue);
    } else if (phase === 'primary') {
      const { sessionId, generation } = check(await call(open)).session;
      check(await rpc('revoke'));
      const boundary = commands.length;
      const result = await call({ action: 'capture', sessionId, generation, requestId: 'primary',
        grantRef: 'clean', maxPauseMs: 800, include: [{ kind: 'registers', names: ['pc'] }] });
      const tail = commands.slice(boundary);
      const stored = read().find(row => row.id === 'clean');
      log({ tail, stored: stored.actions, storedImpact: stored.impact, ok: result.ok,
        code: result.error?.code, reason: result.error?.details?.reason, next: result.error?.next,
        cleanupUses: cleanupUses() });
      deny(result);
      assert.equal(result.error.code, 'permission_denied');
      assert.equal(result.error.details.reason, 'grant-not-found');
      assert.match(result.error.next, /request human approval/);
      assert.deepEqual(tail, []);
      assert.ok(!commands.some(command => /^(halt|reg |resume)/.test(command)));
      assert.deepEqual(stored.actions, ['cleanup', 'capture']);
      assert.deepEqual(stored.impact, ['all']);
      assert.equal(cleanupUses(), 0);
      const rows = await waitAudit(row => row.action === 'debug.control' && row.outcome === 'blocked'
        && row.details.grantId === 'clean' && row.details.grantResult === 'grant-not-found');
      assert.ok(rows.some(row => row.action === 'debug.control' && row.outcome === 'blocked'
        && row.details.grantId === 'clean' && row.details.grantResult === 'grant-not-found'));
    } else if (phase === 'cleanupPath') {
      check(await rpc('approve'));
      const { sessionId, generation } = check(await call(open)).session;
      const pending = call({ action: 'capture', sessionId, generation, requestId: 'cleanupPath',
        grantRef: grant.id, cleanupGrantRef: 'clean', maxPauseMs: 800,
        include: [{ kind: 'registers', names: ['pc'] }] });
      const deadline = Date.now() + 3000;
      while (!commands.includes('halt') && Date.now() < deadline) await new Promise(done => setTimeout(done, 2));
      assert.ok(commands.includes('halt'));
      check(await rpc('revoke'));
      const boundary = commands.length;
      assert.equal(commands.at(-1), 'halt');
      const result = await pending;
      const tail = commands.slice(boundary);
      const stored = read().find(row => row.id === 'clean');
      log({ tail, after: result.after, restore: result.restore, warning: result.error?.details?.warning,
        reason: result.error?.details?.reason, stored: stored.actions, cleanupUses: cleanupUses() });
      deny(result);
      assert.deepEqual(tail, []);
      assert.equal(result.after, 'unknown');
      assert.equal(result.restore, 'preserved');
      assert.equal(result.error.details.reason, 'capture-authorization-lost');
      assert.equal(result.error.details.warning, 'manual-intervention-required');
      assert.equal(cleanupUses(), 0);
      assert.ok(!commands.some(command => /^reg /.test(command)));
      assert.ok(!commands.includes('resume'));
      assert.deepEqual(stored.actions, ['cleanup', 'capture']);
      assert.deepEqual(stored.impact, ['all']);
    } else if (phase === 'ordinary') {
      check(await rpc('approve'));
      check(await rpc('approve', ROOT_TOKEN, 'shell', {
        ...grant, id: 'clean', actions: ['capture'], impact: ['all'],
      }));
      const { sessionId, generation } = check(await call(open)).session;
      check(await rpc('revoke'));
      const boundary = commands.length;
      const result = await call({ action: 'capture', sessionId, generation, requestId: 'ordinary',
        grantRef: 'clean', maxPauseMs: 800, include: [{ kind: 'registers', names: ['pc'] }] });
      const tail = commands.slice(boundary);
      const stored = read().find(row => row.id === 'clean');
      log({ tail, stored: stored.actions, ok: result.ok, after: result.after,
        restore: result.restore?.status });
      check(result);
      assert.deepEqual(stored.actions, ['capture']);
      assert.equal(result.after, 'running');
      assert.equal(result.restore.status, 'resumed');
      assert.ok(tail.includes('halt') && tail.includes('reg pc') && tail.includes('resume'));
    } else if (phase === 'revoke') {
      assert.ok(read().some(row => row.id === 'clean'));
      const revoked = check(await rpc('revoke', ROOT_TOKEN, 'shell', { id: 'clean' }));
      assert.equal(revoked.value.revoked, 'clean');
      const rows = await waitAudit(row => row.action === 'debug.approval' && row.outcome === 'succeeded'
        && row.details.grantResult === 'revoked' && row.details.grantId === 'clean');
      const row = rows.find(candidate => candidate.action === 'debug.approval'
        && candidate.outcome === 'succeeded' && candidate.details.grantResult === 'revoked'
        && candidate.details.grantId === 'clean');
      log({ revoked: revoked.value.revoked, auditActions: row.details.actions,
        auditImpact: row.details.impact, remaining: read().map(item => item.id) });
      assert.equal(row.details.actions, 'cleanup,capture');
      assert.equal(row.details.impact, 'all');
      assert.ok(!read().some(item => item.id === 'clean'));
      assert.ok(read().some(item => item.id === 'test-A'));
      const exact = check(await rpc('approve', ROOT_TOKEN, 'shell', {
        ...grant, id: 'clean', actions: ['cleanup'], impact: ['control'],
      }));
      assert.deepEqual(exact.value.grant.actions, ['cleanup']);
    }
  } finally { await host.close(); await services.dispose(); }
}
`;
const withOldApprovals = text => text.replace('  syncBuiltinESMExports();',
  "  registerHooks({load(url,c,next){const r=next(url,c);return url.endsWith('/host/debug-approvals.js')?{...r,source:"
  + JSON.stringify(oldApprovals) + "}:r;}}); syncBuiltinESMExports();");
const cases = [
  ['old', 'old-home', withOldApprovals],
  ['primary', 'old-home', text => text],
  ['cleanupPath', 'old-home', text => text],
  ['old', 'revoke-home', withOldApprovals],
  ['revoke', 'revoke-home', text => text],
  ['ordinary', 'ordinary-home', text => text],
];
try {
  for (const [label, folder, prepare] of cases) {
    const text = prepare(driver + body);
    writeFileSync(runFile, text);
    const result = spawnSync(process.execPath, [runFile, label, join(root, folder)],
      { encoding: 'utf8', timeout: 20000 });
    process.stdout.write(result.stdout);
    if (result.status !== 0) process.stderr.write(result.stderr);
    assert.equal(result.status, 0, result.stderr);
  }
} finally { rmSync(root, { recursive: true, force: true }); }
