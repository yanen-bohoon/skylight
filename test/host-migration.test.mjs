import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  COLD_BACKUP_RETENTION_MS,
  COLD_BACKUP_TOP_FILES,
  P5_FAILURE_REPORT_FILE,
  P5_HISTORY_FILENAME,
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
import { DeviceTimelineStore } from '../host/device-timeline.js';
import { FlashRecordStore } from '../host/flash-records.js';
import { DeviceEvidenceService } from '../host/device-evidence.js';
import { JsonFileDocumentStore, acquireP5MaintenanceLock, createSshStorage, isP5MaintenanceLockHeld, p5MaintenanceLockPath, p5MaintenanceStatus } from '../host/ssh-storage.js';
import { createMainHost } from '../app/main.mjs';
import { resolveHostDirectory, resolveLockPaths } from '../app/announce.mjs';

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

function waitFor(predicate, { timeoutMs = 10000, intervalMs = 10 } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = async () => {
      try {
        const value = await predicate();
        if (value) return resolve(value);
      } catch {
        // 继续轮询直到超时。
      }
      if (Date.now() >= deadline) return reject(new Error('waitFor timeout'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function spawnNodeScript(script, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => stdout, errors: () => stderr };
}

function killChild(child) {
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
}

async function stopChild(handle) {
  killChild(handle.child);
  await Promise.race([handle.exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
}

function isolatedCliEnv(baseRoot, home, customRoot = null) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_STATE_HOME: join(baseRoot, 'state'),
    LOCALAPPDATA: join(baseRoot, 'state'),
  };
  delete env.SKYLIGHT_HOME;
  delete env.IO_WORKBENCH_HOME;
  if (customRoot !== null) env.SKYLIGHT_HOME = customRoot;
  return env;
}

function runCli(args, env) {
  return spawnSync(process.execPath, ['app/migrate.mjs', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env,
  });
}

function runP5ChildUntilKill(paths, killStep, timestamp) {
  const moduleUrl = pathToFileURL(join(process.cwd(), 'app', 'p5-migrator.mjs')).href;
  const script = `
    import { runP5Migration } from ${JSON.stringify(moduleUrl)};
    const result = await runP5Migration({
      dataDir: process.env.P5_DATA_DIR,
      sshDir: process.env.P5_SSH_DIR,
      logsDir: process.env.P5_LOGS_DIR,
      commit: true,
      timestamp: ${JSON.stringify(timestamp)},
      projectAssignments: { uncategorized: 'proj-alpha' },
      hooks: {
        afterStepWrite: (id) => {
          if (id === process.env.P5_KILL_STEP) process.kill(process.pid, 'SIGKILL');
        },
      },
    });
    process.stdout.write(JSON.stringify({ status: result.status }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      P5_DATA_DIR: paths.dataDir,
      P5_SSH_DIR: paths.sshDir,
      P5_LOGS_DIR: paths.logsDir,
      P5_KILL_STEP: killStep,
    },
  });
  const killed = process.platform === 'win32'
    ? (child.signal === 'SIGKILL' || (child.status !== null && child.status !== 0))
    : child.signal === 'SIGKILL';
  assert.equal(killed, true, `child must be SIGKILLed after ${killStep}: ${child.stderr}`);
  return child;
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

  // 已确认代次事件进入生产时间线文档形态；未确认代次事件只进历史归档。
  const timeline = JSON.parse(await readFile(join(paths.sshDir, 'device-timeline.json'), 'utf8'));
  assert.equal(timeline.devices.length, 1);
  assert.deepEqual(timeline.devices[0].events.map((event) => event.kind), ['boot']);
  assert.equal(timeline.devices[0].events[0].validity, 'observed');
  const history = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_HISTORY_FILENAME), 'utf8'));
  assert.equal(history.events.length, 3, '只有无法确认代次的旧事件进历史归档');
  for (const event of history.events) {
    assert.ok(TIMELINE_EVENT_KINDS.includes(event.kind), '派生 kind 不进迁移事件');
    assert.equal(event.historyOnly, true);
    assert.equal(event.validity, 'unverified');
    for (const ref of event.evidenceRefs) {
      assert.equal(evidenceRefProblem(ref), null);
      assert.equal(normalizeEvidenceRef(ref) !== null, true);
    }
  }
  const flash = JSON.parse(await readFile(join(paths.sshDir, 'flash-records.json'), 'utf8'));
  assert.equal(flash.records[0].targetDeviceId, null, 'stableId 未升格');
  assert.equal(flash.records[0].binding, 'candidate');
  assert.deepEqual(flash.records[0].deviceKey, { projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001' });
  assert.equal(flash.records[0].evidenceRefs[0].offsetBytes, 30);
  assert.equal('rawByteOffset' in flash.records[0].evidenceRefs[0], false);
  assert.equal(existsSync(join(paths.sshDir, 'sessions-index.json')), false, '迁移索引不留在生产根目录');
  assert.equal(existsSync(join(paths.sshDir, P5_HISTORY_FILENAME)), false, '历史归档不留在生产根目录');

  // SSH 旧档案按 executionHostId 归位，targetDeviceId 不被污染。
  const sessionsIndex = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, 'sessions-index.json'), 'utf8'));
  const sshSession = sessionsIndex.devSessions.find((session) => session.executionHostIds.length > 0);
  assert.ok(sshSession, 'SSH 会话按 executionHostId 建立');
  assert.equal(sshSession.targetDeviceId, null, 'SSH 不按 targetDeviceId 归并');

  // 已完成阶段重跑：产物未改 → no-op（不生成新冷备、不改 mtime/内容）；篡改产物 → 拒绝并抛 SHA 错。
  const rerun = await runP5Migration({ dataDir: paths.dataDir, sshDir: paths.sshDir, logsDir: paths.logsDir, commit: true });
  assert.equal(rerun.status, 'noop');
  const coldBackups = (await readdir(join(paths.dataDir, 'cold-backup'))).filter((name) => name.startsWith('P5-'));
  assert.deepEqual(coldBackups, ['P5-2027-01-15T08-00-00'], '重跑不重复冷备');

  // 不可变迁移产物被篡改 → 拒绝并抛 SHA 错；生产可追加文档的 no-op 另见 B2 定向用例。
  await writeFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_HISTORY_FILENAME), '{"version":1,"events":[]}', 'utf8');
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
  const history = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_HISTORY_FILENAME), 'utf8'));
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

test('migration P5 B1: migrated timeline/flash/audit enter production stores; unconfirmed events stay archive-only', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  // 给 host-audit 追加一条命中 SSH 旧档案的条目：其既有 details 必须保留，不能被引用回填清空成 {}。
  const hostAuditFile = join(paths.sshDir, 'host-audit.json');
  const seededAudit = JSON.parse(await readFile(hostAuditFile, 'utf8'));
  seededAudit.entries.push({
    at: 1_800_000_000_030,
    actor: 'agent',
    clientKind: 'mcp',
    clientPid: 123,
    sessionId: 'ssh-2',
    sessionType: 'ssh',
    project: 'proj-alpha',
    action: 'ssh.exec',
    outcome: 'succeeded',
    code: null,
    details: { reason: 'ok' },
  });
  await writeFile(hostAuditFile, JSON.stringify(seededAudit), 'utf8');

  const committed = await runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'b1',
    projectAssignments: { uncategorized: 'proj-alpha' },
  });
  assert.equal(committed.status, 'committed');

  const storage = createSshStorage({ dataDir: paths.sshDir });
  // 生产权威读取路径 1：DeviceTimelineStore 读新文档形态，已确认代次事件可见、未确认不进投影。
  const timeline = new DeviceTimelineStore({ documentStore: storage.deviceTimeline });
  const query = await timeline.query({
    projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001', now: 1_800_000_010_000,
  });
  assert.deepEqual(query.events.map((event) => event.kind), ['boot']);
  const boot = query.events.find((event) => event.kind === 'boot');
  assert.equal(boot.bootEpoch, 2);
  assert.equal(boot.validity, 'observed', '缺省 validity 不再被当成 unverified 丢出投影');
  assert.equal(boot.seq, 1);
  assert.equal(query.events.some((event) => event.kind === 'wake-boot'), false, '未确认代次事件不进当前投影');

  // 历史归档只收未确认代次/未归位事件，且位于 migration-p5/ 而非冒充生产根文档。
  const history = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_HISTORY_FILENAME), 'utf8'));
  assert.equal(history.events.length, 3);
  assert.ok(history.events.every((event) => event.historyOnly === true));
  assert.ok(history.events.some((event) => event.kind === 'wake-boot'));

  // 生产权威读取路径 2：FlashRecordStore.list({projectKey, stableId}) 命中且 deviceKey/四轴保留。
  const flashStore = new FlashRecordStore({ documentStore: storage.flashRecords });
  const listed = await flashStore.list({ projectKey: 'proj-alpha', stableId: 'USB-SERIAL-OLD-001' });
  assert.equal(listed.total, 1);
  const record = listed.records[0];
  assert.deepEqual(record.deviceKey, { projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001' });
  assert.equal(record.targetDeviceId, null);
  assert.equal(record.binding, 'candidate');
  assert.equal(record.executed, true);
  assert.equal(record.verification, 'passed');
  assert.equal(record.outcome, 'succeeded');
  assert.equal(record.deviceAfter, 'unverified');
  assert.equal(record.evidenceRefs[0].offsetBytes, 30);

  // 生产权威读取路径 3：HostAuditLog 的文档仍保留原 details，且可继续追加新审计行。
  const auditView = await storage.hostAudit.read();
  assert.equal(auditView.entries.find((entry) => entry.sessionId === 'ssh-2')?.details?.reason, 'ok');
  assert.equal(auditView.entries.find((entry) => entry.sessionId === 'serial-log-1')?.details?.reason, 'ok');
  const audit = new HostAuditLog({ documentStore: storage.hostAudit });
  await audit.record({
    client: { kind: 'cli', pid: 1 }, sessionId: 's', sessionType: 'serial', project: 'proj-alpha',
    action: 'serial.open', outcome: 'succeeded',
  });
  const afterAudit = await storage.hostAudit.read();
  assert.equal(afterAudit.entries.find((entry) => entry.sessionId === 'ssh-2')?.details?.reason, 'ok');

  // 证据服务经生产存储读取同一批迁移事实（boot/offline + flash），不是只写不读。
  const evidence = new DeviceEvidenceService({ timeline, flashRecords: flashStore, now: () => 1_800_000_010_000 });
  const report = await evidence.report({
    projectKey: 'proj-alpha', deviceIds: ['USB-SERIAL-OLD-001'], now: 1_800_000_010_000,
  });
  assert.equal(report.events.length, 1);
  assert.equal(report.flashes.length, 1);
  assert.equal(report.flashes[0].outcome, 'succeeded');

  // 旧索引/历史文件不留在生产根目录。
  for (const name of ['sessions-index.json', 'channel-index.json', P5_HISTORY_FILENAME]) {
    assert.equal(existsSync(join(paths.sshDir, name)), false, `${name} 不应作为生产根文档存在`);
  }
  assert.equal(existsSync(join(paths.sshDir, P5_MIGRATION_DIR, 'sessions-index.json')), true);
});

test('migration P5 B2: SIGKILL during switch keeps production on pre-switch snapshot; rollback restores overwritten docs', async (t) => {
  for (const killStep of ['device-timeline', 'history-archive']) {
    const paths = await workspace(t);
    await seedLegacyStorage(paths);
    const before = {
      timeline: await readFile(join(paths.sshDir, 'device-timeline.json')),
      flash: await readFile(join(paths.sshDir, 'flash-records.json')),
      hostAudit: await readFile(join(paths.sshDir, 'host-audit.json')),
    };
    const moduleUrl = pathToFileURL(join(process.cwd(), 'app', 'p5-migrator.mjs')).href;
    const script = `
      import { runP5Migration } from ${JSON.stringify(moduleUrl)};
      const result = await runP5Migration({
        dataDir: process.env.P5_DATA_DIR,
        sshDir: process.env.P5_SSH_DIR,
        logsDir: process.env.P5_LOGS_DIR,
        commit: true,
        timestamp: 'sigkill-${killStep}',
        projectAssignments: { uncategorized: 'proj-alpha' },
        hooks: {
          afterStepWrite: (id) => {
            if (id === process.env.P5_KILL_STEP) process.kill(process.pid, 'SIGKILL');
          },
        },
      });
      process.stdout.write(JSON.stringify({ status: result.status }));
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        P5_DATA_DIR: paths.dataDir,
        P5_SSH_DIR: paths.sshDir,
        P5_LOGS_DIR: paths.logsDir,
        P5_KILL_STEP: killStep,
      },
    });
    // Windows 不暴露 POSIX signal，process.kill(pid,'SIGKILL') 以非零退出码直接终止进程。
    const killed = process.platform === 'win32'
      ? (child.signal === 'SIGKILL' || (child.status !== null && child.status !== 0))
      : child.signal === 'SIGKILL';
    assert.equal(killed, true, `子进程必须在 ${killStep} 写出后被 SIGKILL：${child.stderr}`);
    assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false, 'SIGKILL 后不得暴露完成标记');
    const manifestAfterKill = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE), 'utf8'));
    assert.equal(manifestAfterKill.inProgress, true);
    // 磁盘上的生产文档确实已经被半成品覆盖（这样才证明读侧门闸/回滚真的在起作用）。
    const rawTimeline = JSON.parse(await readFile(join(paths.sshDir, 'device-timeline.json'), 'utf8'));
    assert.equal(rawTimeline.devices.length, 1, '写出后磁盘时间线已是迁移新形态');

    // marker 未落 + inProgress：生产读侧必须读切换前快照，而不是半成品。
    const halfStorage = createSshStorage({ dataDir: paths.sshDir });
    const timelineDuring = new DeviceTimelineStore({ documentStore: halfStorage.deviceTimeline });
    const oldQuery = await timelineDuring.query({
      projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001', now: 1_800_000_010_000,
    });
    assert.deepEqual(oldQuery.events.map((event) => event.kind), ['boot', 'offline', 'wake-boot'],
      '切换标记未落时生产必须继续读旧时间线而不是半成品');
    const flashDuring = new FlashRecordStore({ documentStore: halfStorage.flashRecords });
    const oldFlash = await flashDuring.list({ projectKey: 'proj-alpha', stableId: 'USB-SERIAL-OLD-001' });
    assert.equal(oldFlash.records[0].devSessionId, undefined, '切换标记未落时生产读旧 FlashRecord');
    const rawFlash = JSON.parse(await readFile(join(paths.sshDir, 'flash-records.json'), 'utf8'));
    if (killStep === 'history-archive') {
      assert.equal(typeof rawFlash.records[0].devSessionId, 'string', '截至最后一步写出时磁盘 FlashRecord 已是新形态');
    }

    // 判据①回滚：真正恢复被覆盖的生产文档、删除本阶段新建文件、清掉临时产物。
    const rolled = await rollbackP5Migration({ sshDir: paths.sshDir, postSwitchSmokeOk: false });
    assert.equal(rolled.allowed, true);
    assert.equal(rolled.mode, 'discard-temp');
    assert.equal(rolled.rolledBack, true);
    assert.equal(rolled.restoredSnapshot, true);
    assert.equal((await readFile(join(paths.sshDir, 'device-timeline.json'))).equals(before.timeline), true);
    assert.equal((await readFile(join(paths.sshDir, 'flash-records.json'))).equals(before.flash), true);
    assert.equal((await readFile(join(paths.sshDir, 'host-audit.json'))).equals(before.hostAudit), true);
    assert.equal(existsSync(join(paths.sshDir, P5_MIGRATION_DIR, 'sessions-index.json')), false);
    assert.equal(existsSync(join(paths.sshDir, P5_MIGRATION_DIR, P5_HISTORY_FILENAME)), false);
    const manifestAfterRollback = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE), 'utf8'));
    assert.equal(manifestAfterRollback.inProgress, false);

    // 回滚后生产读活文档（旧事件），且可以重新完整提交迁移。
    const afterStorage = createSshStorage({ dataDir: paths.sshDir });
    const restoredStore = new DeviceTimelineStore({ documentStore: afterStorage.deviceTimeline });
    const restoredQuery = await restoredStore.query({
      projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001', now: 1_800_000_010_000,
    });
    assert.equal(restoredQuery.events.length, 3, '回滚后生产读回旧文档');
    const recommitted = await runP5Migration({
      dataDir: paths.dataDir,
      sshDir: paths.sshDir,
      logsDir: paths.logsDir,
      commit: true,
      timestamp: `after-rb-${killStep}`,
      projectAssignments: { uncategorized: 'proj-alpha' },
    });
    assert.equal(recommitted.status, 'committed');
    const newStorage = createSshStorage({ dataDir: paths.sshDir });
    const newStore = new DeviceTimelineStore({ documentStore: newStorage.deviceTimeline });
    const newQuery = await newStore.query({
      projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001', now: 1_800_000_010_000,
    });
    assert.deepEqual(newQuery.events.map((event) => event.kind), ['boot']);
  }
});

test('migration P5 B2: rerun after commit is noop even after production appends; mutable shape-only verification', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  const committed = await runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'b2-noop',
    projectAssignments: { uncategorized: 'proj-alpha' },
  });
  assert.equal(committed.status, 'committed');

  // 切换后生产继续向时间线追加新事件。
  const storage = createSshStorage({ dataDir: paths.sshDir });
  const timeline = new DeviceTimelineStore({ documentStore: storage.deviceTimeline });
  const appended = await timeline.append('proj-alpha', 'USB-SERIAL-OLD-001', {
    kind: 'online', at: new Date(1_800_000_002_000).toISOString(), sessionId: 'serial-live-after-p5',
  });
  assert.equal(appended.kind, 'online');
  const rawAfterAppend = JSON.parse(await readFile(join(paths.sshDir, 'device-timeline.json'), 'utf8'));
  assert.equal(rawAfterAppend.devices[0].events.some((event) => event.kind === 'online'), true);

  const rerun = await runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'must-not-create-backup',
  });
  assert.equal(rerun.status, 'noop', '生产追加后重跑仍是 noop，不得因字节 SHA 变化报 checksum-artifact');
  const coldBackups = (await readdir(join(paths.dataDir, 'cold-backup'))).filter((name) => name.startsWith('P5-'));
  assert.deepEqual(coldBackups, ['P5-b2-noop'], 'noop 不新建冷备');
  const freshStore = new DeviceTimelineStore({ documentStore: createSshStorage({ dataDir: paths.sshDir }).deviceTimeline });
  const freshQuery = await freshStore.query({
    projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001', now: 1_800_000_010_000,
  });
  assert.deepEqual(freshQuery.events.map((event) => event.kind), ['boot', 'online']);

  // 生产文档被写成损坏 JSON（形状不合法）仍必须被重跑拒绝，不能把不可读文档当 noop。
  await writeFile(join(paths.sshDir, 'device-timeline.json'), '{"version":1,"devices":', 'utf8');
  await assert.rejects(
    runP5Migration({ dataDir: paths.dataDir, sshDir: paths.sshDir, logsDir: paths.logsDir, commit: true }),
    (error) => error.reason === 'checksum-artifact',
  );
});


test('migration P5 P1-a: fallback legacy source snapshot survives SIGKILL resume without losing flash records', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  // 复现：只有备用路径 dataDir/flash-records.json 有旧记录，目标 ssh/flash-records.json 原先不存在。
  const fallbackFlash = await readFile(join(paths.sshDir, 'flash-records.json'));
  await mkdir(paths.dataDir, { recursive: true });
  await writeFile(join(paths.dataDir, 'flash-records.json'), fallbackFlash);
  await rm(join(paths.sshDir, 'flash-records.json'));

  runP5ChildUntilKill(paths, 'device-timeline', 'p1a-kill');
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false);
  assert.equal(JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE), 'utf8')).inProgress, true);
  const targetIndex = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, 'pre-switch-snapshot', 'snapshot-files.json'), 'utf8'));
  assert.equal(targetIndex.files.find((item) => item.file === 'flash-records.json')?.existed, false, '原目标快照记 existed:false');
  const sourceIndex = JSON.parse(await readFile(join(paths.sshDir, P5_MIGRATION_DIR, 'pre-switch-snapshot', 'legacy-sources.json'), 'utf8'));
  const flashSource = sourceIndex.files.find((item) => item.name === 'flash-records.json');
  assert.equal(flashSource?.existed, true, '旧源快照记录备用路径实际选中的字节');
  assert.equal(flashSource.sha256, sha256Hex(fallbackFlash));

  const resumed = await runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'p1a-kill',
    projectAssignments: { uncategorized: 'proj-alpha' },
  });
  assert.equal(resumed.status, 'committed');
  const flashDoc = JSON.parse(await readFile(join(paths.sshDir, 'flash-records.json'), 'utf8'));
  assert.equal(flashDoc.records.length, 1, '备用路径旧记录不得因 target existed:false 丢失');
  assert.equal(flashDoc.records[0].flashId, 'flash-1');
  assert.deepEqual(flashDoc.records[0].deviceKey, { projectKey: 'proj-alpha', deviceId: 'USB-SERIAL-OLD-001' });
  assert.equal(flashDoc.records[0].evidenceRefs[0].offsetBytes, 30);
  const store = new FlashRecordStore({ documentStore: createSshStorage({ dataDir: paths.sshDir }).flashRecords });
  const listed = await store.list({ projectKey: 'proj-alpha', stableId: 'USB-SERIAL-OLD-001' });
  assert.equal(listed.total, 1);
  assert.equal(JSON.parse(await readFile(join(paths.dataDir, 'flash-records.json'), 'utf8')).records.length, 1, '备用路径旧源文件未被破坏');
});

test('migration P5 P1-b: interrupted switch blocks production writes; concurrent migration serializes; missing snapshot stays blocked', async (t) => {
  // 1) 中断后：读侧命中旧快照，写侧被维护锁/清单阻断，磁盘不新增；续跑提交后不丢已拒绝写入。
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  runP5ChildUntilKill(paths, 'device-timeline', 'p1b-write');
  const storage = createSshStorage({ dataDir: paths.sshDir });
  const before = await storage.hostAudit.read();
  assert.equal(before.entries.length, 1, '中断后生产读旧快照 1 条');
  const extra = { ...before.entries[0], at: 1_800_000_000_099, sessionId: 'prod-write-after-kill', action: 'serial.open' };
  await assert.rejects(
    () => storage.hostAudit.write({ version: 1, entries: [...before.entries, extra] }),
    (error) => error?.code === 'ssh/storage-unavailable',
  );
  const audit = new HostAuditLog({ documentStore: storage.hostAudit });
  await assert.rejects(
    () => audit.record({
      client: { kind: 'cli', pid: 1 }, sessionId: 'prod-write-after-kill', sessionType: 'serial',
      project: 'proj-alpha', action: 'serial.open', outcome: 'succeeded',
    }),
    (error) => error?.name === 'HostAuditError',
  );
  assert.equal(JSON.parse(await readFile(join(paths.sshDir, 'host-audit.json'), 'utf8')).entries.length, 1, '被拒绝写入不得落盘');
  assert.equal((await p5MaintenanceStatus({ sshDir: paths.sshDir })).active, true);
  const resumed = await runP5Migration({
    dataDir: paths.dataDir, sshDir: paths.sshDir, logsDir: paths.logsDir,
    commit: true, timestamp: 'p1b-write', projectAssignments: { uncategorized: 'proj-alpha' },
  });
  assert.equal(resumed.status, 'committed');
  assert.equal((await storage.hostAudit.read()).entries.length, 1, '续跑后不得出现写侧绕过造成的覆盖/丢行');
  assert.equal((await p5MaintenanceStatus({ sshDir: paths.sshDir })).active, false);

  // 2) 并发迁移：维护锁串行化，一个 committed，另一个在锁后重查 marker 返回 noop。
  const conc = await workspace(t);
  await seedLegacyStorage(conc);
  const results = await Promise.all([
    runP5Migration({ dataDir: conc.dataDir, sshDir: conc.sshDir, logsDir: conc.logsDir, commit: true, timestamp: 'conc-a', projectAssignments: { uncategorized: 'proj-alpha' } }),
    runP5Migration({ dataDir: conc.dataDir, sshDir: conc.sshDir, logsDir: conc.logsDir, commit: true, timestamp: 'conc-b', projectAssignments: { uncategorized: 'proj-alpha' } }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['committed', 'noop']);
  assert.equal(existsSync(join(conc.sshDir, P5_MARKER_FILE)), true);
  assert.equal(existsSync(p5MaintenanceLockPath(conc.sshDir)), true, '常驻锁文件保留');
  assert.equal(await isP5MaintenanceLockHeld({ sshDir: conc.sshDir }), false, '完成后维护锁释放');
  assert.equal(JSON.parse(await readFile(join(conc.sshDir, 'flash-records.json'), 'utf8')).records.length, 1);

  // 3) 快照缺失：读/写/续跑/回滚全部保持阻断，不回落半成品。
  const missing = await workspace(t);
  await seedLegacyStorage(missing);
  runP5ChildUntilKill(missing, 'device-timeline', 'p1b-missing');
  await rm(join(missing.sshDir, P5_MIGRATION_DIR, 'pre-switch-snapshot'), { recursive: true, force: true });
  const missingStorage = createSshStorage({ dataDir: missing.sshDir });
  await assert.rejects(() => missingStorage.hostAudit.read(), (error) => error?.code === 'ssh/storage-unavailable');
  await assert.rejects(
    () => missingStorage.hostAudit.write({ version: 1, entries: [] }),
    (error) => error?.code === 'ssh/storage-unavailable',
  );
  await assert.rejects(
    runP5Migration({ dataDir: missing.dataDir, sshDir: missing.sshDir, logsDir: missing.logsDir, commit: true }),
    (error) => error?.reason === 'snapshot-missing',
  );
  assert.equal(JSON.parse(await readFile(join(missing.sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE), 'utf8')).inProgress, true);
  const rolled = await rollbackP5Migration({ sshDir: missing.sshDir, postSwitchSmokeOk: false });
  assert.equal(rolled.rolledBack, false);
  assert.equal(JSON.parse(await readFile(join(missing.sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE), 'utf8')).inProgress, true, '快照缺失不得 deactivate 清单');
  await assert.rejects(() => missingStorage.hostAudit.read(), (error) => error?.code === 'ssh/storage-unavailable');

  // 4) 恢复失败（目标快照文件缺失）：同样保持阻断。
  const broken = await workspace(t);
  await seedLegacyStorage(broken);
  runP5ChildUntilKill(broken, 'device-timeline', 'p1b-restore-fail');
  await rm(join(broken.sshDir, P5_MIGRATION_DIR, 'pre-switch-snapshot', 'host-audit.json'), { force: true });
  const brokenStorage = createSshStorage({ dataDir: broken.sshDir });
  await assert.rejects(() => brokenStorage.hostAudit.read(), (error) => error?.code === 'ssh/storage-unavailable');
  await assert.rejects(
    runP5Migration({ dataDir: broken.dataDir, sshDir: broken.sshDir, logsDir: broken.logsDir, commit: true }),
    (error) => error?.reason === 'snapshot-missing',
  );
  const brokenRolled = await rollbackP5Migration({ sshDir: broken.sshDir, postSwitchSmokeOk: false });
  assert.equal(brokenRolled.rolledBack, false);
  assert.equal(JSON.parse(await readFile(join(broken.sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE), 'utf8')).inProgress, true);
  await assert.rejects(() => brokenStorage.hostAudit.read(), (error) => error?.code === 'ssh/storage-unavailable');
});

test('migration P5 P1-b: active host lock refuses migration without touching storage', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  await writeJson(join(paths.dataDir, 'host.lock.json'), {
    v: 1, pid: process.pid, pipe: 'pipe-test', discoveryFile: 'discovery-test', startedAt: Date.now(),
  });
  const beforeTimeline = await readFile(join(paths.sshDir, 'device-timeline.json'));
  await assert.rejects(
    runP5Migration({ dataDir: paths.dataDir, sshDir: paths.sshDir, logsDir: paths.logsDir, commit: true }),
    (error) => error?.reason === 'host-active',
  );
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false);
  assert.equal((await readFile(join(paths.sshDir, 'device-timeline.json'))).equals(beforeTimeline), true);
  assert.equal(existsSync(p5MaintenanceLockPath(paths.sshDir)), true, '常驻锁文件保留');
  assert.equal(await isP5MaintenanceLockHeld({ sshDir: paths.sshDir }), false, '被拒迁移不得残留维护锁持有');
});

test('migration P5 P1-b: host startup refuses while P5 maintenance mode is active', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  runP5ChildUntilKill(paths, 'device-timeline', 'p1b-host');
  assert.equal((await p5MaintenanceStatus({ sshDir: paths.sshDir })).active, true);
  const host = await createMainHost({
    directory: join(paths.root, 'host-dir'),
    dataDir: paths.sshDir,
    logsDir: paths.logsDir,
    migrate: null,
    launcherMigration: null,
    storageMigration: null,
    services: null,
    token: Buffer.alloc(32, 1).toString('base64url'),
  });
  assert.equal(host.state, 'error');
  assert.equal(host.acquireError?.code, 'host/start-failed');
  assert.match(host.acquireError?.message ?? '', /P5 migration maintenance/);
  const rolled = await rollbackP5Migration({ sshDir: paths.sshDir, postSwitchSmokeOk: false });
  assert.equal(rolled.rolledBack, true);
  assert.equal((await p5MaintenanceStatus({ sshDir: paths.sshDir })).active, false);
});

test('migration P5 P1-a round2: in-flight production write holds maintenance lock across rename; migration waits and keeps both audit entries', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  const auditPath = join(paths.sshDir, 'host-audit.json');
  let enteredResolve;
  const renameEntered = new Promise((resolve) => { enteredResolve = resolve; });
  let releaseResolve;
  const releaseRename = new Promise((resolve) => { releaseResolve = resolve; });
  let pausedOnce = false;
  const gatedFs = {
    readFile,
    writeFile,
    mkdir,
    chmod,
    async rename(from, to) {
      if (!pausedOnce && to === auditPath) {
        pausedOnce = true;
        enteredResolve();
        await releaseRename;
      }
      return rename(from, to);
    },
  };
  const storage = createSshStorage({ dataDir: paths.sshDir, fileSystem: gatedFs });
  const before = await storage.hostAudit.read();
  assert.equal(before.entries.length, 1);
  const extra = {
    ...before.entries[0],
    at: 1_800_000_000_099,
    sessionId: 'prod-inflight',
    action: 'serial.open',
  };
  const writePromise = storage.hostAudit.write({ version: 1, entries: [...before.entries, extra] });
  await renameEntered;
  assert.equal(existsSync(p5MaintenanceLockPath(paths.sshDir)), true);
  assert.equal(await isP5MaintenanceLockHeld({ sshDir: paths.sshDir }), true, '在途生产写必须持有维护锁直到 rename 完成');
  const migrationPromise = runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'inflight',
    projectAssignments: { uncategorized: 'proj-alpha' },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false);
  assert.equal(
    existsSync(join(paths.sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE)),
    false,
    '迁移必须等待在途写释放维护锁，不得先建立快照/清单',
  );
  assert.equal(JSON.parse(await readFile(auditPath, 'utf8')).entries.length, 1, '在途写仍停在 rename 前');
  releaseResolve();
  await writePromise;
  const committed = await migrationPromise;
  assert.equal(committed.status, 'committed');
  const auditDoc = JSON.parse(await readFile(auditPath, 'utf8'));
  assert.equal(auditDoc.entries.length, 2, '迁移必须基于已完成的在途写快照，不得丢行');
  assert.equal(auditDoc.entries.some((entry) => entry.sessionId === 'prod-inflight'), true);
  assert.equal((await storage.hostAudit.read()).entries.length, 2);
  assert.equal(existsSync(p5MaintenanceLockPath(paths.sshDir)), true);
  assert.equal(await isP5MaintenanceLockHeld({ sshDir: paths.sshDir }), false);
});

test('migration P5 P1-a round2: production write is rejected while migration holds maintenance lock', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  let lockedResolve;
  const locked = new Promise((resolve) => { lockedResolve = resolve; });
  let releaseResolve;
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  const migrationPromise = runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'live-lock',
    projectAssignments: { uncategorized: 'proj-alpha' },
    smokeTest: async () => {
      lockedResolve();
      await release;
      return { ok: true };
    },
  });
  await locked;
  assert.equal(existsSync(p5MaintenanceLockPath(paths.sshDir)), true);
  assert.equal(await isP5MaintenanceLockHeld({ sshDir: paths.sshDir }), true);
  const storage = createSshStorage({ dataDir: paths.sshDir });
  const before = await storage.hostAudit.read();
  const extra = { ...before.entries[0], at: 1_800_000_000_199, sessionId: 'prod-while-locked' };
  await assert.rejects(
    () => storage.hostAudit.write({ version: 1, entries: [...before.entries, extra] }),
    (error) => error?.code === 'ssh/storage-unavailable',
  );
  assert.equal(JSON.parse(await readFile(join(paths.sshDir, 'host-audit.json'), 'utf8')).entries.length, 1);
  releaseResolve();
  const committed = await migrationPromise;
  assert.equal(committed.status, 'committed');
  assert.equal(JSON.parse(await readFile(join(paths.sshDir, 'host-audit.json'), 'utf8')).entries.length, 1);
});

test('migration P5 P1-b round2: real CLI rejects active Host lock under custom SKYLIGHT_HOME', async (t) => {
  const base = await workspace(t);
  const customRoot = base.dataDir;
  const paths = { root: base.root, dataDir: customRoot, sshDir: base.sshDir, logsDir: base.logsDir };
  await seedLegacyStorage(paths);
  const home = join(base.root, 'home');
  const env = isolatedCliEnv(base.root, home, customRoot);
  const hostDirectory = resolveHostDirectory({ env, platform: process.platform, home });
  const hostLockFile = resolveLockPaths({ directory: hostDirectory }).lockFile;
  assert.equal(hostLockFile, join(customRoot, 'skylight', 'host.lock.json'));
  await writeJson(hostLockFile, {
    v: 1, pid: process.pid, pipe: 'pipe-custom', discoveryFile: 'discovery-custom', startedAt: Date.now(),
  });
  const beforeTimeline = await readFile(join(paths.sshDir, 'device-timeline.json'));
  const result = runCli(['--phase', 'P5', '--commit'], env);
  assert.notEqual(result.status, 0, `CLI 必须拒绝活跃 Host：${result.stderr}`);
  assert.match(result.stderr, /host-active/);
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false, '被拒 CLI 不得写出完成标记');
  assert.equal((await readFile(join(paths.sshDir, 'device-timeline.json'))).equals(beforeTimeline), true);
  assert.equal(existsSync(p5MaintenanceLockPath(paths.sshDir)), true);
  assert.equal(await isP5MaintenanceLockHeld({ sshDir: paths.sshDir }), false);
});

test('migration P5 P1-b round2: real CLI rejects active Host lock under default storage root', async (t) => {
  const base = await workspace(t);
  const storageRoot = join(base.root, 'state', 'skylight');
  const paths = { root: base.root, dataDir: storageRoot, sshDir: join(storageRoot, 'ssh'), logsDir: join(storageRoot, 'logs') };
  await seedLegacyStorage(paths);
  const home = join(base.root, 'home');
  const env = isolatedCliEnv(base.root, home, null);
  const hostDirectory = resolveHostDirectory({ env, platform: process.platform, home });
  assert.equal(hostDirectory, storageRoot);
  const hostLockFile = resolveLockPaths({ directory: hostDirectory }).lockFile;
  assert.equal(hostLockFile, join(storageRoot, 'host.lock.json'));
  await writeJson(hostLockFile, {
    v: 1, pid: process.pid, pipe: 'pipe-default', discoveryFile: 'discovery-default', startedAt: Date.now(),
  });
  const beforeTimeline = await readFile(join(paths.sshDir, 'device-timeline.json'));
  const result = runCli(['--phase', 'P5', '--commit'], env);
  assert.notEqual(result.status, 0, `CLI 必须拒绝活跃 Host：${result.stderr}`);
  assert.match(result.stderr, /host-active/);
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false);
  assert.equal((await readFile(join(paths.sshDir, 'device-timeline.json'))).equals(beforeTimeline), true);
  assert.equal(existsSync(p5MaintenanceLockPath(paths.sshDir)), true);
  assert.equal(await isP5MaintenanceLockHeld({ sshDir: paths.sshDir }), false);
});

test('migration P5 P1-b round2: rollback acquires maintenance lock and refuses active Host; live migration lock stays intact', async (t) => {
  const paths = await workspace(t);
  await seedLegacyStorage(paths);
  const committed = await runP5Migration({
    dataDir: paths.dataDir,
    sshDir: paths.sshDir,
    logsDir: paths.logsDir,
    commit: true,
    timestamp: 'rb-host-active',
    projectAssignments: { uncategorized: 'proj-alpha' },
  });
  assert.equal(committed.status, 'committed');
  const committedTimeline = await readFile(join(paths.sshDir, 'device-timeline.json'));
  const hostLockFile = join(paths.dataDir, 'host.lock.json');
  await writeJson(hostLockFile, {
    v: 1, pid: process.pid, pipe: 'pipe-rb', discoveryFile: 'discovery-rb', startedAt: Date.now(),
  });
  const blocked = await rollbackP5Migration({ sshDir: paths.sshDir, postSwitchSmokeOk: false });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.rolledBack, false);
  assert.equal(blocked.reason, 'host-active');
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), true, '活跃 Host 时不得撤销标记');
  assert.equal((await readFile(join(paths.sshDir, 'device-timeline.json'))).equals(committedTimeline), true);
  assert.equal(existsSync(p5MaintenanceLockPath(paths.sshDir)), true, '常驻锁文件保留');
  assert.equal(await isP5MaintenanceLockHeld({ sshDir: paths.sshDir }), false, '回滚不得残留自己的锁持有');
  await rm(hostLockFile, { force: true });
  const rolled = await rollbackP5Migration({ sshDir: paths.sshDir, postSwitchSmokeOk: false });
  assert.equal(rolled.rolledBack, true);
  assert.equal(existsSync(join(paths.sshDir, P5_MARKER_FILE)), false);

  // 另一个活迁移持锁时：回滚必须拒绝且不得删除/覆盖对方的锁。
  const lockedPaths = await workspace(t);
  await seedLegacyStorage(lockedPaths);
  const liveLock = await acquireP5MaintenanceLock({
    sshDir: lockedPaths.sshDir, kind: 'migration', waitMs: 1000, pollMs: 5,
  });
  const liveLockPath = p5MaintenanceLockPath(lockedPaths.sshDir);
  const liveLockText = await readFile(liveLockPath, 'utf8');
  try {
    const busy = await rollbackP5Migration({ sshDir: lockedPaths.sshDir, postSwitchSmokeOk: false });
    assert.equal(busy.allowed, false);
    assert.equal(busy.rolledBack, false);
    assert.equal(busy.reason, 'migration-busy');
    assert.equal(existsSync(liveLockPath), true);
    assert.equal(await readFile(liveLockPath, 'utf8'), liveLockText, '回滚不得删除或覆盖活迁移锁');
    assert.equal(await isP5MaintenanceLockHeld({ sshDir: lockedPaths.sshDir }), true, '回滚不得释放活迁移锁');
  } finally {
    await liveLock.release();
  }
});

test('migration P5 P1-b round2: process-level Host startup and migration are mutually exclusive on maintenance lock', async (t) => {
  const mainUrl = pathToFileURL(join(process.cwd(), 'app', 'main.mjs')).href;
  const migratorUrl = pathToFileURL(join(process.cwd(), 'app', 'p5-migrator.mjs')).href;
  const hostScript = `
    import { createMainHost } from ${JSON.stringify(mainUrl)};
    import { existsSync } from 'node:fs';
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitGate = async (name) => {
      const file = process.env[name];
      if (!file) return;
      const deadline = Date.now() + 15000;
      while (!existsSync(file)) {
        if (Date.now() > deadline) throw new Error('gate timeout ' + name);
        await sleep(10);
      }
    };
    const host = await createMainHost({
      directory: process.env.HOST_DIRECTORY,
      dataDir: process.env.HOST_DATA_DIR,
      logsDir: process.env.HOST_LOGS_DIR,
      shellMode: 'never',
      services: null,
      migrate: null,
      launcherMigration: null,
      storageMigration: null,
      acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
      listen: async () => {
        process.stdout.write('HOST_LISTEN_PAUSED\\n');
        await waitGate('HOST_LISTEN_GATE');
        return { url: 'http://127.0.0.1:1', close: async () => {} };
      },
      warn: () => {},
    });
    const startupState = host.state;
    process.stdout.write('HOST_RESULT ' + JSON.stringify({ state: startupState, error: host.acquireError ?? null }) + '\\n');
    await waitGate('HOST_EXIT_GATE');
    await host.dispose?.();
    process.exit(startupState === 'running' ? 0 : 1);
  `;
  const migrationScript = `
    import { runP5Migration } from ${JSON.stringify(migratorUrl)};
    import { existsSync } from 'node:fs';
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitGate = async (file) => {
      const deadline = Date.now() + 15000;
      while (!existsSync(file)) {
        if (Date.now() > deadline) throw new Error('gate timeout');
        await sleep(10);
      }
    };
    try {
      const gate = process.env.MIGRATION_GATE_FILE;
      const result = await runP5Migration({
        dataDir: process.env.MIGRATION_DATA_DIR,
        sshDir: process.env.MIGRATION_SSH_DIR,
        logsDir: process.env.MIGRATION_LOGS_DIR,
        commit: true,
        timestamp: process.env.MIGRATION_TIMESTAMP ?? 'concurrent',
        projectAssignments: { uncategorized: 'proj-alpha' },
        ...(gate ? { smokeTest: async () => {
          process.stdout.write('MIGRATION_LOCKED\\n');
          await waitGate(gate);
          return { ok: true };
        } } : {}),
      });
      process.stdout.write('MIGRATION_RESULT ' + JSON.stringify({ status: result.status }) + '\\n');
    } catch (error) {
      process.stdout.write('MIGRATION_ERROR ' + JSON.stringify({
        reason: error?.reason ?? null,
        message: error?.message ?? String(error),
      }) + '\\n');
      process.exitCode = 1;
    }
  `;

  // A) 迁移持锁暂停时，Host 启动必须拒绝而非在锁外启动服务；迁移提交后新 Host 才能在完成标记之上启动。
  const a = await workspace(t);
  await seedLegacyStorage(a);
  const migGate = join(a.root, 'migration.gate');
  const hostExitA = join(a.root, 'host-exit-a.gate');
  const migA = spawnNodeScript(migrationScript, {
    MIGRATION_DATA_DIR: a.dataDir,
    MIGRATION_SSH_DIR: a.sshDir,
    MIGRATION_LOGS_DIR: a.logsDir,
    MIGRATION_TIMESTAMP: 'concurrent-mig-first',
    MIGRATION_GATE_FILE: migGate,
  });
  let hostA = null;
  let hostA2 = null;
  try {
    await waitFor(() => migA.output().includes('MIGRATION_LOCKED'));
    assert.equal(existsSync(p5MaintenanceLockPath(a.sshDir)), true);
    assert.equal(await isP5MaintenanceLockHeld({ sshDir: a.sshDir }), true);
    assert.equal(existsSync(join(a.sshDir, P5_MARKER_FILE)), false);
    hostA = spawnNodeScript(hostScript, {
      HOST_DIRECTORY: a.dataDir,
      HOST_DATA_DIR: a.sshDir,
      HOST_LOGS_DIR: a.logsDir,
      HOST_LISTEN_GATE: '',
      HOST_EXIT_GATE: hostExitA,
    });
    await waitFor(() => hostA.output().includes('HOST_RESULT'));
    assert.match(hostA.output(), /"state":"error"/, '迁移持锁时 Host 必须在同一维护锁上拒绝启动');
    assert.match(hostA.output(), /host\/start-failed/);
    assert.match(hostA.output(), /P5 migration maintenance/);
    await writeFile(hostExitA, 'exit', 'utf8');
    const refusedExit = await hostA.exited;
    assert.equal(refusedExit.code, 1, `refused host should exit 1: ${hostA.errors()} ${hostA.output()}`);
    assert.equal(hostA.output().includes('HOST_LISTEN_PAUSED'), false, '被拒 Host 不得进入服务监听');
    await writeFile(migGate, 'release', 'utf8');
    const migExit = await migA.exited;
    assert.equal(migExit.code, 0, `migration failed: ${migA.errors()} ${migA.output()}`);
    assert.match(migA.output(), /"status":"committed"/);
    const hostExitA2 = join(a.root, 'host-exit-a2.gate');
    hostA2 = spawnNodeScript(hostScript, {
      HOST_DIRECTORY: a.dataDir,
      HOST_DATA_DIR: a.sshDir,
      HOST_LOGS_DIR: a.logsDir,
      HOST_LISTEN_GATE: '',
      HOST_EXIT_GATE: hostExitA2,
    });
    await waitFor(() => hostA2.output().includes('HOST_RESULT'));
    assert.match(hostA2.output(), /"state":"running"/);
    assert.equal(existsSync(join(a.sshDir, P5_MARKER_FILE)), true);
    await writeFile(hostExitA2, 'exit', 'utf8');
    const hostExit = await hostA2.exited;
    assert.equal(hostExit.code, 0, `host failed: ${hostA2.errors()} ${hostA2.output()}`);
  } finally {
    await stopChild(migA);
    if (hostA !== null) await stopChild(hostA);
    if (hostA2 !== null) await stopChild(hostA2);
  }

  // B) Host 启动持锁（listen 前暂停）时，迁移必须等待；Host 写出 host.lock 后迁移才拒绝 host-active。
  const b = await workspace(t);
  await seedLegacyStorage(b);
  const beforeTimeline = await readFile(join(b.sshDir, 'device-timeline.json'));
  const listenGate = join(b.root, 'listen.gate');
  const hostExitB = join(b.root, 'host-exit-b.gate');
  const hostB = spawnNodeScript(hostScript, {
    HOST_DIRECTORY: b.dataDir,
    HOST_DATA_DIR: b.sshDir,
    HOST_LOGS_DIR: b.logsDir,
    HOST_LISTEN_GATE: listenGate,
    HOST_EXIT_GATE: hostExitB,
  });
  let migB = null;
  try {
    await waitFor(() => hostB.output().includes('HOST_LISTEN_PAUSED'));
    assert.equal(existsSync(p5MaintenanceLockPath(b.sshDir)), true);
    assert.equal(await isP5MaintenanceLockHeld({ sshDir: b.sshDir }), true, 'Host 启动必须实际持有维护锁');
    assert.equal(existsSync(join(b.dataDir, 'host.lock.json')), false, 'listen 前尚未写 host.lock.json');
    migB = spawnNodeScript(migrationScript, {
      MIGRATION_DATA_DIR: b.dataDir,
      MIGRATION_SSH_DIR: b.sshDir,
      MIGRATION_LOGS_DIR: b.logsDir,
      MIGRATION_TIMESTAMP: 'concurrent-host-first',
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(migB.child.exitCode, null, '迁移必须等待 Host 启动释放维护锁');
    assert.equal(existsSync(join(b.sshDir, P5_MARKER_FILE)), false);
    await writeFile(listenGate, 'release', 'utf8');
    await waitFor(() => hostB.output().includes('HOST_RESULT'));
    assert.match(hostB.output(), /"state":"running"/);
    assert.equal(existsSync(join(b.dataDir, 'host.lock.json')), true);
    const migExit = await migB.exited;
    assert.equal(migExit.code, 1);
    assert.match(migB.output(), /"reason":"host-active"/);
    assert.equal(existsSync(join(b.sshDir, P5_MARKER_FILE)), false);
    assert.equal((await readFile(join(b.sshDir, 'device-timeline.json'))).equals(beforeTimeline), true);
    assert.equal(existsSync(p5MaintenanceLockPath(b.sshDir)), true, '常驻锁文件保留');
    assert.equal(await isP5MaintenanceLockHeld({ sshDir: b.sshDir }), false, '迁移被拒后不得残留维护锁持有');
    await writeFile(hostExitB, 'exit', 'utf8');
    const hostExit = await hostB.exited;
    assert.equal(hostExit.code, 0, `host failed: ${hostB.errors()} ${hostB.output()}`);
  } finally {
    if (migB !== null) await stopChild(migB);
    await stopChild(hostB);
  }
});
