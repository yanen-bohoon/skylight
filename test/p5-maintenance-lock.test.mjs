import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  P5_MAINTENANCE_DIR,
  P5_MAINTENANCE_LOCK_FILE,
  P5MaintenanceLockError,
  acquireP5MaintenanceLock,
  createSshStorage,
  isP5MaintenanceLockHeld,
  p5MaintenanceLockPath,
  p5MaintenanceStatus,
} from '../host/ssh-storage.js';

const WORKERS = 12;
const ITERATIONS = 80;

function waitFor(predicate, { timeoutMs = 60000, intervalMs = 10 } = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = async () => {
      try {
        const value = await predicate();
        if (value) return resolve(value);
      } catch {
        // keep polling until deadline
      }
      if (Date.now() >= deadline) return reject(new Error('waitFor timeout'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function spawnLockWorker({ workerId, sshDir, stateDir, activeDir, readyFile, startFile, lockModuleUrl }) {
  const script = `
    import { existsSync } from 'node:fs';
    import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { acquireP5MaintenanceLock } from ${JSON.stringify(lockModuleUrl)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFile = async (file) => {
      const deadline = Date.now() + 30000;
      while (!existsSync(file)) {
        if (Date.now() > deadline) throw new Error('barrier timeout');
        await sleep(5);
      }
    };
    const sshDir = process.env.SSH_DIR;
    const stateDir = process.env.STATE_DIR;
    const activeDir = process.env.ACTIVE_DIR;
    const readyFile = process.env.READY_FILE;
    const startFile = process.env.START_FILE;
    const workerId = process.env.WORKER_ID;
    const iterations = Number(process.env.ITERATIONS);
    const kind = Number(workerId) % 2 === 0 ? 'migration' : 'storage-write';
    await mkdir(activeDir, { recursive: true });
    await writeFile(readyFile, '1');
    await waitFile(startFile);
    let entered = 0;
    let maxActive = 0;
    const errors = [];
    for (let i = 0; i < iterations; i += 1) {
      let marker = null;
      let lock = null;
      try {
        lock = await acquireP5MaintenanceLock({ sshDir, kind, waitMs: 60000, pollMs: 5 });
        marker = join(activeDir, workerId + '-' + i + '-' + process.pid);
        await writeFile(marker, '1');
        const active = await readdir(activeDir);
        if (active.length > maxActive) maxActive = active.length;
        const counterPath = join(stateDir, 'counter.txt');
        let n = 0;
        try { n = Number(await readFile(counterPath, 'utf8')) || 0; } catch {}
        await writeFile(counterPath, String(n + 1), 'utf8');
        entered += 1;
      } catch (error) {
        errors.push({
          iteration: i,
          code: error?.code ?? null,
          reason: error?.reason ?? null,
          message: error?.message ?? String(error),
        });
        break;
      } finally {
        if (marker !== null) await rm(marker, { force: true }).catch(() => {});
        if (lock !== null) await lock.release();
      }
    }
    process.stdout.write(JSON.stringify({ workerId, entered, maxActive, errors }));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SSH_DIR: sshDir,
      STATE_DIR: stateDir,
      ACTIVE_DIR: activeDir,
      READY_FILE: readyFile,
      START_FILE: startFile,
      WORKER_ID: String(workerId),
      ITERATIONS: String(ITERATIONS),
    },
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

async function runContentionScenario(t, { label, warm }) {
  const root = await mkdtemp(join(tmpdir(), `p5-lock-${label}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sshDir = join(root, 'ssh');
  const stateDir = join(root, 'state');
  const activeDir = join(root, 'active');
  await mkdir(stateDir, { recursive: true });
  await mkdir(activeDir, { recursive: true });
  await writeFile(join(stateDir, 'counter.txt'), '0', 'utf8');
  if (warm) {
    await mkdir(sshDir, { recursive: true });
    const warmLock = await acquireP5MaintenanceLock({ sshDir, kind: 'migration', waitMs: 1000, pollMs: 5 });
    await warmLock.release();
  }
  const lockModuleUrl = pathToFileURL(join(process.cwd(), 'host', 'ssh-storage.js')).href;
  const readyDir = join(root, 'ready');
  await mkdir(readyDir, { recursive: true });
  const startFile = join(root, 'start.gate');
  const workers = [];
  try {
    for (let workerId = 0; workerId < WORKERS; workerId += 1) {
      workers.push(spawnLockWorker({
        workerId,
        sshDir,
        stateDir,
        activeDir,
        readyFile: join(readyDir, String(workerId)),
        startFile,
        lockModuleUrl,
      }));
    }
    await waitFor(async () => {
      const ready = await readdir(readyDir).catch(() => []);
      return ready.length === WORKERS;
    });
    await writeFile(startFile, 'go', 'utf8');
    const exits = await Promise.all(workers.map((worker) => worker.exited));
    const results = [];
    for (let index = 0; index < workers.length; index += 1) {
      const worker = workers[index];
      const exit = exits[index];
      assert.equal(exit.code, 0, `worker ${index} failed (${exit.signal}): ${worker.errors()}`);
      let parsed;
      try {
        parsed = JSON.parse(worker.output());
      } catch (error) {
        assert.fail(`worker ${index} output is not JSON: ${worker.output()} / ${worker.errors()} / ${error}`);
      }
      results.push(parsed);
    }
    const allErrors = results.flatMap((result) => result.errors);
    assert.deepEqual(allErrors, [], `${label}: zero acquire errors expected, got ${JSON.stringify(allErrors)}`);
    assert.equal(results.reduce((sum, result) => sum + result.entered, 0), WORKERS * ITERATIONS, `${label}: every critical section entered`);
    assert.equal(Math.max(...results.map((result) => result.maxActive)), 1, `${label}: max simultaneous holders must be 1`);
    const counter = Number(await readFile(join(stateDir, 'counter.txt'), 'utf8'));
    assert.equal(counter, WORKERS * ITERATIONS, `${label}: zero lost writes expected`);
    assert.deepEqual(await readdir(activeDir), [], `${label}: no active marker left behind`);
    const lockPath = p5MaintenanceLockPath(sshDir);
    assert.equal(existsSync(lockPath), true, `${label}: persistent lock file must remain`);
    const probe = await acquireP5MaintenanceLock({ sshDir, kind: 'migration', waitMs: 0, pollMs: 5 });
    await probe.release();
  } finally {
    for (const worker of workers) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        try { worker.child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
  }
}

test('P5 maintenance lock: 80x12 cross-process contention on cold directory', { timeout: 120000 }, async (t) => {
  await runContentionScenario(t, { label: 'cold', warm: false });
});

test('P5 maintenance lock: 80x12 cross-process contention on existing directory', { timeout: 120000 }, async (t) => {
  await runContentionScenario(t, { label: 'warm', warm: true });
});


function spawnScript(script, env = {}) {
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

test('P5 maintenance lock: holder crash releases kernel lock and allows immediate takeover', { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p5-lock-crash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sshDir = join(root, 'ssh');
  const readyFile = join(root, 'ready');
  const lockModuleUrl = pathToFileURL(join(process.cwd(), 'host', 'ssh-storage.js')).href;
  const script = `
    import { writeFile } from 'node:fs/promises';
    import { acquireP5MaintenanceLock } from ${JSON.stringify(lockModuleUrl)};
    const lock = await acquireP5MaintenanceLock({ sshDir: process.env.SSH_DIR, kind: 'migration', waitMs: 5000, pollMs: 5 });
    await writeFile(process.env.READY_FILE, lock.token);
    setInterval(() => {}, 1000);
  `;
  const holder = spawnScript(script, { SSH_DIR: sshDir, READY_FILE: readyFile });
  try {
    await waitFor(() => existsSync(readyFile));
    assert.equal(await isP5MaintenanceLockHeld({ sshDir }), true, 'child must hold kernel lock');
    await assert.rejects(
      () => acquireP5MaintenanceLock({ sshDir, kind: 'storage-write', waitMs: 0, pollMs: 5, rejectKinds: ['migration'] }),
      (error) => error instanceof P5MaintenanceLockError && error.reason === 'migration-busy',
    );
    holder.child.kill('SIGKILL');
    const exit = await holder.exited;
    assert.equal(exit.signal !== null || exit.code !== 0, true, 'holder must be killed, not exit normally');
    assert.equal(await isP5MaintenanceLockHeld({ sshDir }), false, 'kernel must release lock after process death');
    assert.deepEqual(await p5MaintenanceStatus({ sshDir }), { active: false, reason: null }, 'stale lock file content must not look active');
    const takeover = await acquireP5MaintenanceLock({ sshDir, kind: 'migration', waitMs: 1000, pollMs: 5 });
    await takeover.release();
    assert.equal(existsSync(p5MaintenanceLockPath(sshDir)), true, 'persistent lock file must survive crash and takeover');
  } finally {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      try { holder.child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
});

test('P5 maintenance lock: late release is idempotent and cannot release a newer holder', { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p5-lock-late-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sshDir = join(root, 'ssh');
  const first = await acquireP5MaintenanceLock({ sshDir, kind: 'migration', waitMs: 1000, pollMs: 5 });
  await first.release();
  const second = await acquireP5MaintenanceLock({ sshDir, kind: 'storage-write', waitMs: 1000, pollMs: 5 });
  assert.equal(await isP5MaintenanceLockHeld({ sshDir }), true);
  // 迟到的旧释放：不能删锁文件，也不能释放第二个持有者的内核锁。
  await first.release();
  await first.release();
  assert.equal(existsSync(p5MaintenanceLockPath(sshDir)), true, 'late release must not delete persistent lock file');
  assert.equal(await isP5MaintenanceLockHeld({ sshDir }), true, 'second holder must remain locked');
  const lockModuleUrl = pathToFileURL(join(process.cwd(), 'host', 'ssh-storage.js')).href;
  const probeScript = `
    import { acquireP5MaintenanceLock } from ${JSON.stringify(lockModuleUrl)};
    try {
      const lock = await acquireP5MaintenanceLock({ sshDir: process.env.SSH_DIR, kind: 'migration', waitMs: 0, pollMs: 5 });
      await lock.release();
      process.stdout.write('acquired');
    } catch (error) {
      process.stdout.write(JSON.stringify({ reason: error?.reason ?? null, code: error?.code ?? null }));
    }
  `;
  const probe = spawnScript(probeScript, { SSH_DIR: sshDir });
  const probeExit = await probe.exited;
  assert.equal(probeExit.code, 0, probe.errors());
  assert.equal(probe.output(), JSON.stringify({ reason: 'migration-busy', code: 'ssh/p5-lock' }), 'another process must still see the second holder');
  await second.release();
  await second.release();
  assert.equal(await isP5MaintenanceLockHeld({ sshDir }), false, 'release of second holder must free kernel lock');
  const third = await acquireP5MaintenanceLock({ sshDir, kind: 'migration', waitMs: 1000, pollMs: 5 });
  await third.release();
});

test('P5 maintenance lock: migration holder blocks ordinary storage writes across processes without losing writes', { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p5-lock-migration-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sshDir = join(root, 'ssh');
  await mkdir(sshDir, { recursive: true });
  const auditFile = join(sshDir, 'host-audit.json');
  await writeFile(auditFile, JSON.stringify({ version: 1, entries: [{ at: 1, action: 'seed' }] }), 'utf8');
  const readyFile = join(root, 'ready');
  const releaseFile = join(root, 'release');
  const lockModuleUrl = pathToFileURL(join(process.cwd(), 'host', 'ssh-storage.js')).href;
  const script = `
    import { existsSync } from 'node:fs';
    import { writeFile } from 'node:fs/promises';
    import { acquireP5MaintenanceLock } from ${JSON.stringify(lockModuleUrl)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const lock = await acquireP5MaintenanceLock({ sshDir: process.env.SSH_DIR, kind: 'migration', waitMs: 5000, pollMs: 5 });
    await writeFile(process.env.READY_FILE, lock.token);
    const deadline = Date.now() + 30000;
    while (!existsSync(process.env.RELEASE_FILE)) {
      if (Date.now() > deadline) throw new Error('release gate timeout');
      await sleep(5);
    }
    await lock.release();
    process.stdout.write('released');
  `;
  const holder = spawnScript(script, { SSH_DIR: sshDir, READY_FILE: readyFile, RELEASE_FILE: releaseFile });
  try {
    await waitFor(() => existsSync(readyFile));
    assert.deepEqual(await p5MaintenanceStatus({ sshDir }), { active: true, reason: 'locked' });
    const storage = createSshStorage({ dataDir: sshDir });
    const before = await storage.hostAudit.read();
    assert.equal(before.entries.length, 1);
    const extra = { at: 2, action: 'during-migration' };
    await assert.rejects(
      () => storage.hostAudit.write({ version: 1, entries: [...before.entries, extra] }),
      (error) => error?.code === 'ssh/storage-unavailable',
    );
    assert.equal((await readFile(auditFile, 'utf8')), JSON.stringify({ version: 1, entries: [{ at: 1, action: 'seed' }] }), 'rejected write must not reach disk');
    await writeFile(releaseFile, 'go');
    const exit = await holder.exited;
    assert.equal(exit.code, 0, holder.errors());
    assert.equal(holder.output(), 'released');
    await storage.hostAudit.write({ version: 1, entries: [...before.entries, extra] });
    const after = await storage.hostAudit.read();
    assert.equal(after.entries.length, 2, 'write after migration release must persist');
    assert.equal(existsSync(p5MaintenanceLockPath(sshDir)), true, 'lock file remains persistent');
  } finally {
    if (holder.child.exitCode === null && holder.child.signalCode === null) {
      try { holder.child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
});

test('P5 maintenance lock: unclear directory/file permissions or non-file paths fail closed', { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p5-lock-failclosed-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1) lock path 被目录占用：两平台都必须 fail closed。
  const directoryConflict = join(root, 'directory-conflict');
  const conflictLockPath = p5MaintenanceLockPath(directoryConflict);
  await mkdir(conflictLockPath, { recursive: true });
  await assert.rejects(
    () => acquireP5MaintenanceLock({ sshDir: directoryConflict, waitMs: 100, pollMs: 5 }),
    (error) => error instanceof P5MaintenanceLockError && error.reason === 'lock-failed',
  );

  if (process.platform === 'win32') return;

  // 2) 私有目录权限过宽：拒绝写。
  const looseDir = join(root, 'loose-dir');
  const looseLockDir = join(looseDir, P5_MAINTENANCE_DIR);
  await mkdir(looseLockDir, { recursive: true, mode: 0o755 });
  await chmod(looseLockDir, 0o755);
  await assert.rejects(
    () => acquireP5MaintenanceLock({ sshDir: looseDir, waitMs: 100, pollMs: 5 }),
    (error) => error instanceof P5MaintenanceLockError && error.reason === 'lock-failed',
  );

  // 3) 锁文件权限过宽：拒绝写。
  const looseFile = join(root, 'loose-file');
  const looseFilePath = p5MaintenanceLockPath(looseFile);
  await mkdir(join(looseFile, P5_MAINTENANCE_DIR), { recursive: true, mode: 0o700 });
  await writeFile(looseFilePath, '{}', { mode: 0o644 });
  await chmod(looseFilePath, 0o644);
  await assert.rejects(
    () => acquireP5MaintenanceLock({ sshDir: looseFile, waitMs: 100, pollMs: 5 }),
    (error) => error instanceof P5MaintenanceLockError && error.reason === 'lock-failed',
  );

  // 4) 锁文件或目录为符号链接：拒绝写。
  const symlinkFile = join(root, 'symlink-file');
  const symlinkFilePath = p5MaintenanceLockPath(symlinkFile);
  await mkdir(join(symlinkFile, P5_MAINTENANCE_DIR), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'outside-target'), '{}', { mode: 0o600 });
  await symlink(join(root, 'outside-target'), symlinkFilePath);
  await assert.rejects(
    () => acquireP5MaintenanceLock({ sshDir: symlinkFile, waitMs: 100, pollMs: 5 }),
    (error) => error instanceof P5MaintenanceLockError && error.reason === 'lock-failed',
  );

  const symlinkDir = join(root, 'symlink-dir');
  await mkdir(symlinkDir, { recursive: true, mode: 0o700 });
  await mkdir(join(root, 'outside-dir'), { recursive: true, mode: 0o700 });
  await symlink(join(root, 'outside-dir'), join(symlinkDir, P5_MAINTENANCE_DIR));
  await assert.rejects(
    () => acquireP5MaintenanceLock({ sshDir: symlinkDir, waitMs: 100, pollMs: 5 }),
    (error) => error instanceof P5MaintenanceLockError && error.reason === 'lock-failed',
  );

  // 5) 正常释放后常驻文件/目录仍保持私有。
  const valid = join(root, 'valid');
  const lock = await acquireP5MaintenanceLock({ sshDir: valid, kind: 'migration', waitMs: 1000, pollMs: 5 });
  await lock.release();
  const lockPath = p5MaintenanceLockPath(valid);
  assert.equal(existsSync(lockPath), true);
  const fileStats = await lstat(lockPath);
  const dirStats = await lstat(join(valid, P5_MAINTENANCE_DIR));
  assert.equal(fileStats.mode & 0o077, 0, 'persistent lock file must stay private');
  assert.equal(dirStats.mode & 0o077, 0, 'stable lock directory must stay private');
  assert.equal(P5_MAINTENANCE_LOCK_FILE, 'maintenance.lock');
});


test('P5 maintenance lock: zero-wait contender rejects immediately while first caller is still acquiring', { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'p5-lock-zero-wait-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sshDir = join(root, 'ssh');
  let firstSettled = false;
  const firstPromise = acquireP5MaintenanceLock({ sshDir, kind: 'migration', waitMs: 5000, pollMs: 5 })
    .finally(() => { firstSettled = true; });
  // The first caller has synchronously enqueued its pending turn, but its
  // holder assignment has not completed yet (loadKernelApi/open awaits).
  assert.equal(firstSettled, false, 'first acquisition should still be pending');
  const started = Date.now();
  const second = await Promise.race([
    acquireP5MaintenanceLock({ sshDir, kind: 'storage-write', waitMs: 0, pollMs: 5 })
      .then((lock) => ({ acquired: true, lock }), (error) => ({ acquired: false, error })),
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 500)),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(second.timedOut, undefined, 'zero-wait contender must not wait behind a pending acquisition');
  assert.equal(second.acquired, false, 'zero-wait contender must be rejected');
  assert.equal(second.error instanceof P5MaintenanceLockError, true);
  assert.equal(second.error.reason, 'migration-busy');
  assert.equal(firstSettled, false, 'first acquisition must still be pending when second is rejected');
  assert.equal(elapsed < 500, true, `zero-wait rejection should be immediate (${elapsed}ms)`);
  const firstLock = await firstPromise;
  try {
    const whileHeld = await acquireP5MaintenanceLock({ sshDir, kind: 'storage-write', waitMs: 0, pollMs: 5 })
      .then((lock) => ({ acquired: true, lock }), (error) => ({ acquired: false, error }));
    assert.equal(whileHeld.acquired, false, 'zero-wait contender must reject while holder is established');
    assert.equal(whileHeld.error instanceof P5MaintenanceLockError, true);
    assert.equal(whileHeld.error.reason, 'migration-busy');
  } finally {
    await firstLock.release();
  }
  const next = await acquireP5MaintenanceLock({ sshDir, kind: 'migration', waitMs: 1000, pollMs: 5 });
  await next.release();
});
