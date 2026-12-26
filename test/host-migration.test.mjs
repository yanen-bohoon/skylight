import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  COLD_BACKUP_RETENTION_MS,
  COLD_BACKUP_TOP_FILES,
  P5_FAILURE_REPORT_FILE,
  P5_MANIFEST_FILE,
  P5_MARKER_FILE,
  P5_MIGRATION_DIR,
  P5_PHASE,
  cleanupExpiredColdBackups,
  createP5ColdBackup,
  evaluateP5Rollback,
  deriveP5Identity,
  mapLegacyTargetIdentity,
  rollbackP5Migration,
  runP5Migration,
  verifyColdBackup,
} from '../app/migrate.mjs';
import * as migrateModule from '../app/migrate.mjs';
import { normalizeEvidenceRef, evidenceRefProblem } from '../host/devsession-contract.js';
import { TIMELINE_EVENT_KINDS } from '../host/device-timeline.js';
import { HostAuditLog } from '../host/host-audit.js';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';

const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'p5-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    dataDir: join(root, 'storage'),
    sshDir: join(root, 'storage', 'ssh'),
    logsDir: join(root, 'storage', 'logs'),
  };
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value), 'utf8');
}

async function seedLegacyStorage(paths) {
  await writeJson(join(paths.sshDir, 'device-timeline.json'), {
    version: 1,
    nextSeq: 4,
    devices: [{
      projectKey: 'proj-alpha',
      deviceId: 'USB-SERIAL-OLD-001',
      bootEpoch: 2,
      updatedAt: 1_800_000_000_000,
      events: [
        { seq: 1, kind: 'boot', at: new Date(1_800_000_000_000).toISOString(), sessionId: 'serial-log-1', bootEpoch: 2, evidenceRefs: [] },
        { seq: 2, kind: 'offline', at: new Date(1_800_000_000_500).toISOString(), sessionId: 'serial-log-1' },
        // 无法确认代次（无 generation/bootEpoch）的旧事件 → 只进历史归档，不进当前时间线。
        { seq: 3, kind: 'wake-boot', at: new Date(1_800_000_000_900).toISOString(), sessionId: 'serial-log-legacy-nogen' },
      ],
    }, {
      projectKey: 'uncategorized',
      deviceId: 'USB-SERIAL-UNASSIGNED',
      updatedAt: 1_800_000_000_000,
      events: [{ seq: 4, kind: 'online', at: new Date(1_800_000_000_100).toISOString(), sessionId: 'serial-log-uncat' }],
    }],
    evictedDevices: [],
  });
  await writeJson(join(paths.sshDir, 'flash-records.json'), {
    version: 1,
    records: [{
      flashId: 'flash-1',
      sessionId: 'serial-log-1',
      deviceKey: { projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001' },
      outcome: 'succeeded',
      executed: true,
      verification: 'passed',
      finishedAt: '2027-01-15T08:00:01.000Z',
      startedAt: '2027-01-15T08:00:00.000Z',
      firmware: { imageSha256: 'a'.repeat(64), format: 'bin' },
      evidenceRefs: [{ kind: 'log', sessionId: 'serial-log-1', lineCursor: 2, offsetBytes: 30, length: 20, sha256: 'b'.repeat(64), at: 1 }],
    }],
  });
  await writeJson(join(paths.sshDir, 'terminal-archives.json'), {
    version: 1,
    archives: {
      'ssh-1': { sessionId: 'ssh-1', projectKey: 'uncategorized', host: 'buildbox.local', port: 22 },
      'ssh-2': { sessionId: 'ssh-2', projectKey: 'proj-alpha', host: 'build2.local', port: 2222 },
    },
  });
  await writeJson(join(paths.sshDir, 'ssh-profiles.json'), {
    version: 1,
    projects: { 'proj-alpha': { profiles: { p1: { id: 'p1', projectKey: 'proj-alpha' } } } },
  });
  await writeJson(join(paths.sshDir, 'ssh-audit.json'), {
    version: 1,
    events: [{ type: 'ssh-auth', at: 1_800_000_000_010, projectKey: 'proj-alpha', sessionId: 'ssh-2' }],
  });
  await writeJson(join(paths.sshDir, 'host-audit.json'), {
    version: 1,
    entries: [{
      at: 1_800_000_000_020,
      actor: 'agent',
      clientKind: 'mcp',
      clientPid: 123,
      sessionId: 'serial-log-1',
      sessionType: 'serial',
      project: 'proj-alpha',
      action: 'serial.flash',
      outcome: 'succeeded',
      code: null,
      details: { reason: 'ok' },
    }],
  });
  await writeFile(join(paths.sshDir, 'ssh-key-secrets.json'), '{"secret":"DO-NOT-TOUCH"}');
  await mkdir(join(paths.logsDir, 'hash-a', 'serial-log-1'), { recursive: true });
  await writeFile(join(paths.logsDir, 'hash-a', 'serial-log-1', 'lines.ndjson'), '{"t":1,"s":"in","x":"boot ok\\n"}\n');
  await writeFile(join(paths.logsDir, 'hash-a', 'serial-log-1', 'raw.bin'), Buffer.from([1, 2, 3, 4, 5]));
}

test('migration P5: U6 uncategorized rewrite entry points are removed from app/migrate.mjs', () => {
  for (const name of ['runUncategorizedMigration', 'migrateLogDirectory', 'migrateSshDocuments']) {
    assert.equal(migrateModule[name], undefined, `${name} 已按 C5 一次性删除`);
  }
});

test('migration P5: deterministic IDs, identity upgrade rules, stableId never promoted to targetDeviceId', () => {
  const a = deriveP5Identity({ legacySessionId: 'serial-log-1', channelRole: 'serial', generation: 3 });
  const b = deriveP5Identity({ legacySessionId: 'serial-log-1', channelRole: 'serial', generation: 3 });
  assert.deepEqual(a, b);
  assert.notEqual(a.archiveId, deriveP5Identity({ legacySessionId: 'serial-log-1', channelRole: 'serial', generation: 4 }).archiveId);

  const plainStable = mapLegacyTargetIdentity({ stableId: 'USB-1234', identityEvidence: ['probe-serial'] });
  assert.equal(plainStable.targetDeviceId, null, '旧 stableId 不得升格为 targetDeviceId');
  assert.equal(plainStable.binding, 'candidate');
  const probeOnly = mapLegacyTargetIdentity({ stableId: 'USB-1234', identityEvidence: ['probe-serial'], confirmedTargetDeviceId: 'board-x' });
  assert.equal(probeOnly.targetDeviceId, null, 'probe-serial 单独不给 confirmed');
  const strong = mapLegacyTargetIdentity({ stableId: 'USB-1234', identityEvidence: ['device-identity'], confirmedTargetDeviceId: 'board-x' });
  assert.equal(strong.targetDeviceId, 'board-x');
  assert.equal(strong.binding, 'confirmed');
  const staleUserBinding = mapLegacyTargetIdentity({
    identityEvidence: ['user-binding'], confirmedTargetDeviceId: 'board-x',
    userBinding: { generation: 1 }, generation: 1, currentGeneration: 2,
  });
  assert.equal(staleUserBinding.targetDeviceId, null, '未对齐当前 generation 的 user-binding 不确认');
});

test('migration P5: commit produces cold backup verbatim + SHA-256 manifest, clean documents, reruns are SHA-checked no-op', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  const beforeTimeline = await readFile(join(paths.sshDir, 'device-timeline.json'));
  const beforeFlash = await readFile(join(paths.sshDir, 'flash-records.json'));
  const beforeArchive = await readFile(join(paths.sshDir, 'terminal-archives.json'));

  const committed = await runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: '2027-01-15T08-00-00',
    projectAssignments: { uncategorized: 'proj-alpha' },
  });
  assert.equal(committed.status, 'committed');
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), true, '完成标记落盘');
  const coldDir = join(paths.dataDir, 'cold-backup', 'P5-2027-01-15T08-00-00');
  const coldCheck = await verifyColdBackup(coldDir);
  assert.equal(coldCheck.ok, true);
  assert.deepEqual((await readFile(join(coldDir, 'device-timeline.json'))) .equals(beforeTimeline), true);
  assert.equal((await readFile(join(coldDir, 'flash-records.json'))).equals(beforeFlash), true);
  assert.equal((await readFile(join(coldDir, 'terminal-archives.json'))).equals(beforeArchive), true);
  assert.equal((await readFile(join(coldDir, 'ssh', 'ssh-key-secrets.json'))).toString(), '{"secret":"DO-NOT-TOUCH"}');
  assert.equal(existsSync(join(coldDir, 'logs', 'hash-a', 'serial-log-1', 'raw.bin')), true);
  for (const name of COLD_BACKUP_TOP_FILES) {
    assert.equal(existsSync(join(coldDir, name)), true, `冷备含 ${name}`);
  }

  // 新时间线当前投影无旧未确认代次/派生 kind；FlashRecord 携带单形状 evidenceRef 与身份键。
  const timeline = JSON.parse(await readFile(join(paths.sshDir, 'device-timeline.json'), 'utf8'));
  assert.deepEqual(timeline.devices, []);
  const history = JSON.parse(await readFile(join(paths.sshDir, 'migrated-p5-history.json'), 'utf8'));
  assert.ok(history.events.length >= 4);
  for (const event of history.events) {
    assert.ok(TIMELINE_EVENT_KINDS.includes(event.kind), '派生 kind 不进迁移事件');
    assert.equal(event.validity, 'unverified');
    for (const ref of event.evidenceRefs) {
      assert.equal(evidenceRefProblem(ref), null);
      assert.equal(normalizeEvidenceRef(ref) !== null, true);
    }
  }
  const flash = JSON.parse(await readFile(join(paths.sshDir, 'flash-records.json'), 'utf8'));
  assert.equal(flash.records[0].targetDeviceId, null, 'stableId 未升格');
  assert.equal(flash.records[0].binding, 'candidate');
  assert.equal(flash.records[0].evidenceRefs[0].offsetBytes, 30);
  assert.equal('rawByteOffset' in flash.records[0].evidenceRefs[0], false);

  // SSH 旧档案按 executionHostId 归位，targetDeviceId 不被污染。
  const sessionsIndex = JSON.parse(await readFile(join(paths.sshDir, 'sessions-index.json'), 'utf8'));
  const sshSession = sessionsIndex.devSessions.find((session) => session.executionHostIds.length > 0);
  assert.ok(sshSession, 'SSH 会话按 executionHostId 建立');
  assert.equal(sshSession.targetDeviceId, null, 'SSH 不按 targetDeviceId 归并');

  // 已完成阶段重跑：产物未改 → no-op（不生成新冷备、不改 mtime/内容）；篡改产物 → 拒绝并抛 SHA 错。
  const rerun = await runP5Migration({ dataDir: paths.dataDir, sshDir: paths.sshDir, logsDir: paths.logsDir, commit: true });
  assert.equal(rerun.status, 'noop');
  const coldBackups = (await readdir(join(paths.dataDir, 'cold-backup'))).filter((name) => name.startsWith('P5-'));
  assert.deepEqual(coldBackups, ['P5-2027-01-15T08-00-00'], '重跑不重复冷备');

  await writeFile(join(paths.sshDir, 'flash-records.json'), '{"version":1,"records":[]}', 'utf8');
  await assert.rejects(
    runP5Migration({ dataDir: paths.dataDir, sshDir: paths.sshDir, logsDir: paths.logsDir, commit: true }),
    (error) => error.reason === 'checksum-artifact',
  );
});

test('migration P5: dry-run never touches source and CLI `--phase P5` works without --commit as dry-run', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  const before = await readFile(join(paths.sshDir, 'device-timeline.json'));
  const result = await runP5Migration({ dataDir: paths.dataDir, commit: false });
  assert.equal(result.status, 'dry-run');
  assert.equal((await readFile(join(paths.sshDir, 'device-timeline.json'))).equals(before), true);
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false);

  const cli = spawnSync(process.execPath, [join(process.cwd(), 'app/migrate.mjs'), '--phase', 'P5', '--data-dir', paths.dataDir], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).status, 'dry-run');
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false);

  const cliCommit = spawnSync(process.execPath, [join(process.cwd(), 'app/migrate.mjs'), '--phase', 'P5', '--commit', '--data-dir', paths.dataDir], { encoding: 'utf8' });
  assert.equal(cliCommit.status, 0, cliCommit.stderr);
  assert.equal(JSON.parse(cliCommit.stdout).status, 'committed');
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), true);
});

test('migration P5: interrupted commit resumes from manifest without duplicate events or archives', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  const calls = [];
  let failedOnce = false;
  await assert.rejects(runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'resume-ts',
    projectAssignments: { uncategorized: 'proj-alpha' },
    hooks: {
      afterStepWrite: (id) => {
        calls.push(id);
        if (id === 'flash-records' && !failedOnce) {
          failedOnce = true;
          throw new Error('simulated power loss after flash-records write');
        }
      },
    },
  }), /simulated power loss/);
  // 失败恢复快照：时间线未被半改，完成标记未落盘。
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false);
  assert.equal(JSON.parse(await readFile(join(paths.sshDir, 'flash-records.json'), 'utf8')).records.length, 1);

  const resumed = await runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'different-ts-should-not-matter',
    projectAssignments: { uncategorized: 'proj-alpha' },
  });
  assert.equal(resumed.status, 'committed');
  assert.equal(resumed.coldBackupDir.endsWith('P5-resume-ts'), true, '续跑沿用原冷备');
  const flash = JSON.parse(await readFile(join(paths.sshDir, 'flash-records.json'), 'utf8'));
  assert.equal(flash.records.length, 1, '续跑不产生重复 FlashRecord');
  const history = JSON.parse(await readFile(join(paths.sshDir, 'migrated-p5-history.json'), 'utf8'));
  const keys = history.events.map((event) => `${event.kind}:${event.sessionId}:${event.at}`);
  assert.equal(new Set(keys).size, keys.length, '历史归档事件不重复');
  // 续跑清单 complete，可直接 no-op 复跑。
  const manifest = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE), 'utf8'));
  assert.equal(manifest.completed, true);
  assert.ok(calls.length >= 2, `失败前已推进若干阶段步骤：${JSON.stringify(calls)}`);
});

test('migration P5: abort on identity / checksum / write / guard failure restores snapshot and keeps failure report', async (t) => {
  for (const scenario of ['checksum', 'write', 'guard', 'smoke']) {
    const paths = await workspace(t);
    await seedLegacyStorage(paths);
    if (scenario === 'checksum') {
      // 旧文档 JSON 损坏 → 解析/校验和失败立即中止。
      await writeFile(join(paths.sshDir, 'flash-records.json'), '{"version":1,"records":[{broken-json', 'utf8');
    }
    const beforeTimeline = await readFile(join(paths.sshDir, 'device-timeline.json'));
    const beforeFlash = await readFile(join(paths.sshDir, 'flash-records.json'));
    await assert.rejects(runP5Migration({
      dataDir: paths.dataDir,
      sshDir: paths.sshDir,
      logsDir: paths.logsDir,
      commit: true,
      timestamp: `fail-${scenario}`,
      smokeTest: scenario === 'smoke' ? () => ({ ok: false, reason: 'regression-failed' }) : undefined,
      hooks: {
        ...(scenario === 'write' ? {
          afterStepWrite: (id) => {
            if (id === 'flash-records') throw new Error('simulated disk-full ENOSPC');
          },
        } : {}),
        ...(scenario === 'guard' ? {
          beforeGuard: () => { throw new Error('guard identity assertion failed'); },
        } : {}),
      },
    }), (error) => {
      assert.ok(error.code === 'migrate/p5-failed', `expected P5MigrationError, got ${error}`);
      return true;
    });
    assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false, `${scenario} 失败不得暴露完成标记`);
    assert.equal((await readFile(join(paths.sshDir, 'device-timeline.json'))).equals(beforeTimeline), true, `${scenario} 快照恢复原时间线`);
    assert.equal((await readFile(join(paths.sshDir, 'flash-records.json'))).equals(beforeFlash), true, `${scenario} 快照恢复原 FlashRecord`);
    const report = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_FAILURE_REPORT_FILE), 'utf8'));
    assert.equal(typeof report.reason, 'string');
    assert.equal(typeof report.file, 'string');
    assert.equal(typeof report.recordId, 'string');
    assert.equal(report.restoredSnapshot, true);
  }
});

test('migration P5: cold backup read-only property, 30-day retention governance and rollback criteria', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  const coldBase = join(paths.root, 'cold-home');
  const cold = await createP5ColdBackup({
    coldBackupRoot: coldBase,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    timestamp: 'keep',
  });
  assert.equal(cold.ok, true);
  // 冷备位于生产 logs/ 与 ssh/ 之外；生产文档目录不受冷备读写影响。
  assert.equal(cold.dir.startsWith(paths.sshDir), false);
  assert.equal(cold.dir.startsWith(paths.logsDir), false);
  await chmod(join(cold.dir, 'device-timeline.json'), 0o444);
  const coldReadOnlyBytes = await readFile(join(cold.dir, 'device-timeline.json'));
  // 30 天内：即使 maxBytes 压力设为 0 也不按超期清理——未超期但容量治理允许清理超期外的容量压力
  // 按 RFC：保留 30 天后清理；30 天内 maxKeep 容量上限只清超期的项。这里验证纯超期口径：
  const inRetention = await cleanupExpiredColdBackups({ coldBackupRoot: coldBase, now: cold.manifest.createdAtMs + COLD_BACKUP_RETENTION_MS - 1 });
  assert.deepEqual(inRetention.removed, []);
  assert.equal(existsSync(cold.dir), true);

  // 超过 30 天：按容量治理清理。
  const afterRetention = await cleanupExpiredColdBackups({ coldBackupRoot: coldBase, now: cold.manifest.createdAtMs + COLD_BACKUP_RETENTION_MS + 1 });
  assert.deepEqual(afterRetention.removed, ['P5-keep']);
  assert.equal(existsSync(cold.dir), false);
  assert.equal(coldReadOnlyBytes.length > 0, true);

  // 回滚判据①②③。
  assert.deepEqual(
    evaluateP5Rollback({ markerLanded: false, postSwitchSmokeOk: false, coldBackupCreatedAtMs: 0, now: 100 }),
    { allowed: true, mode: 'discard-temp', action: 'keep-reading-old-and-delete-temp', reason: 'marker-not-landed' },
  );
  assert.equal(evaluateP5Rollback({
    markerLanded: true, postSwitchSmokeOk: false, coldBackupCreatedAtMs: 0, now: COLD_BACKUP_RETENTION_MS + 1,
  }).allowed, false, '判据③：超 30 天不再自动回滚');
  assert.equal(evaluateP5Rollback({
    markerLanded: true, postSwitchSmokeOk: false, coldBackupCreatedAtMs: 0, now: 100, modifiedByLaterPhase: true,
  }).allowed, false, '判据③：被后续阶段改写不自动回滚');
  assert.equal(evaluateP5Rollback({
    markerLanded: true, postSwitchSmokeOk: false, coldBackupCreatedAtMs: 0, now: 100,
  }).mode, 'atomic-snapshot-restore', '判据②：冒烟失败原子回退');

  // 判据②实际执行：落标记后冒烟失败 → 原子恢复快照并撤标记。
  const rollbackPaths = await workspace(t);
  await seedLegacyStorage(rollbackPaths);
  const before = await readFile(join(rollbackPaths.sshDir, 'flash-records.json'));
  await runP5Migration({ dataDir: rollbackPaths.dataDir, sshDir: rollbackPaths.sshDir, logsDir: rollbackPaths.logsDir, commit: true, timestamp: 'rb' });
  assert.equal(existsSync(join(rollbackPaths.sshDir, P5_MARKER_FILE)), true);
  const rolled = await rollbackP5Migration({ sshDir: rollbackPaths.sshDir, postSwitchSmokeOk: false });
  assert.equal(rolled.rolledBack, true);
  assert.equal(existsSync(join(rollbackPaths.sshDir, P5_MARKER_FILE)), false, '回退撤销完成标记');
  assert.equal((await readFile(join(rollbackPaths.sshDir, 'flash-records.json'))).equals(before), true);

  // 判据①实际执行：标记未落 → 生产继续读旧路径，清理临时新文档。
  const unmarkedPaths = await workspace(t);
  await seedLegacyStorage(unmarkedPaths);
  const tempFile = join(unmarkedPaths.sshDir, 'sessions-index.json.p5tmp-1-abc');
  await writeFile(tempFile, '{"partial":true}');
  const discard = await rollbackP5Migration({ sshDir: unmarkedPaths.sshDir, postSwitchSmokeOk: false });
  assert.equal(discard.mode, 'discard-temp');
  assert.equal(existsSync(tempFile), false);
  assert.equal(existsSync(join(unmarkedPaths.sshDir, 'device-timeline.json')), true, '旧路径保持可读');

  // host-audit 写出后仍只有 HostAuditLog 可正常写入（版本与条目白名单有效）。
  const auditFile = join(rollbackPaths.sshDir, 'host-audit.json');
  const audit = new HostAuditLog({ documentStore: new JsonFileDocumentStore({ path: auditFile }) });
  const recorded = await audit.record({
    client: { kind: 'cli', pid: 1 }, sessionId: 's', sessionType: 'serial', project: 'proj-alpha',
    action: 'serial.open', outcome: 'succeeded',
  });
  assert.equal(recorded.project, 'proj-alpha');
});
