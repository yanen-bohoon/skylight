import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import fsPromises, {
  cp as nodeCp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename as nodeRename,
  rm,
  rm as nodeRm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { resolveSshDataDirectory } from '../host/ssh-storage.js';
import { resolveLogArchiveDirectory } from '../host/log-archive.js';
import { hostStorageBase, resolveHostDirectory, resolveStorageRoot } from '../host/storage-paths.js';
import {
  STORAGE_MIGRATION_MARKER_FILE,
  migrateStorageRoot,
  resolveLegacyStorageRoot,
} from '../app/migrate.mjs';
import { createMainHost } from '../app/main.mjs';
import { createHostServices } from '../app/services.mjs';

/**
 * 存储根迁出 `.dsh`（item 85）：
 * - 新根解析：SKYLIGHT_HOME / 平台默认 / DSH_HOME 被忽略 / ssh 与 logs 兄弟；
 * - 首次启动迁移各分支（全新、rename、跨盘 copy+删、冲突、同路径、幂等、失败回滚）；
 * - 真实调用点：app/main.mjs 启动路径与 app/services.mjs 默认解析路径。
 */

async function workspace(t, prefix = 'storage-root-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function seed(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, 'utf8');
}

/** 只让旧源 ssh/logs → target 的 rename 报 EXDEV；staging → target 的 promote 仍用真 rename。 */
function exdevOnLegacy(legacyRoot) {
  const legacyDirs = new Set([join(legacyRoot, 'ssh'), join(legacyRoot, 'logs')]);
  return async (from, to) => {
    if (legacyDirs.has(from)) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
    return nodeRename(from, to);
  };
}

async function namesIn(directory) {
  try {
    return (await readdir(directory)).sort();
  } catch {
    return [];
  }
}

async function snapshotTree(directory) {
  const entries = {};
  const walk = async (current, prefix = '') => {
    let names;
    try {
      names = await readdir(current);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const full = join(current, name);
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      const info = await stat(full);
      if (info.isDirectory()) {
        entries[`${rel}/`] = 'dir';
        await walk(full, rel);
      } else {
        entries[rel] = { text: await readFile(full, 'utf8'), mtimeMs: info.mtimeMs };
      }
    }
  };
  await walk(directory);
  return entries;
}

const STORAGE_LOCK_PATH_NAME = '.storage-root-migration.lock';

/** 找一个当前不存在的 pid，用来模拟崩溃进程留下的锁。 */
function findDeadPid() {
  for (let pid = 999_999; pid > 999_000; pid -= 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return pid;
    }
  }
  throw new Error('没有找到可用的死 pid');
}

async function writeLockRecord(newRoot, record) {
  await mkdir(newRoot, { recursive: true });
  await writeFile(join(newRoot, STORAGE_LOCK_PATH_NAME), JSON.stringify(record), 'utf8');
}

/**
 * 等一个信号，超时返回 'timeout'；配合 Promise.race 防止“锁被去掉后等待方根本
 * 不进轮询”这类变异把用例挂死而不是判红。
 */
async function raceSignal(signals, timeoutMs = 3_000) {
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([...signals, timeout]);
}

// ---------------------------------------------------------------- 新根解析

test('resolvers: SKYLIGHT_HOME is the storage root and ssh/logs are siblings', () => {
  const env = { SKYLIGHT_HOME: '  /tmp/sky-home  ', DSH_HOME: '/tmp/dsh-home' };
  const ssh = resolveSshDataDirectory({ env, platform: 'linux', home: '/home/tester' });
  const logs = resolveLogArchiveDirectory({ env, platform: 'linux', home: '/home/tester' });
  assert.equal(ssh, join('/tmp/sky-home', 'ssh'));
  assert.equal(logs, join('/tmp/sky-home', 'logs'));
  assert.equal(dirname(ssh), dirname(logs), 'ssh 与 logs 必须兄弟');
  assert.equal(resolveStorageRoot({ env, platform: 'linux', home: '/home/tester' }), '/tmp/sky-home');
});

test('resolvers: DSH_HOME never decides live paths; platform defaults use Skylight roots', () => {
  const winEnv = { DSH_HOME: 'C:/dsh-home', LOCALAPPDATA: 'C:/Users/u/AppData/Local' };
  assert.equal(
    resolveSshDataDirectory({ env: winEnv, platform: 'win32', home: 'C:/Users/u' }),
    join('C:/Users/u/AppData/Local', 'skylight', 'ssh'),
  );
  assert.equal(
    resolveLogArchiveDirectory({ env: winEnv, platform: 'win32', home: 'C:/Users/u' }),
    join('C:/Users/u/AppData/Local', 'skylight', 'logs'),
  );
  // 默认根与发现文件目录同根（%LOCALAPPDATA%\skylight\）。
  assert.equal(
    resolveStorageRoot({ env: winEnv, platform: 'win32', home: 'C:/Users/u' }),
    resolveHostDirectory({ env: winEnv, platform: 'win32', home: 'C:/Users/u' }),
  );

  const linuxEnv = { DSH_HOME: '/tmp/dsh-home', XDG_STATE_HOME: '/state' };
  assert.equal(
    resolveSshDataDirectory({ env: linuxEnv, platform: 'linux', home: '/home/u' }),
    join('/state', 'skylight', 'ssh'),
  );
  assert.equal(
    resolveLogArchiveDirectory({ env: linuxEnv, platform: 'linux', home: '/home/u' }),
    join('/state', 'skylight', 'logs'),
  );
  assert.equal(
    resolveSshDataDirectory({ env: { DSH_HOME: '/tmp/dsh-home' }, platform: 'linux', home: '/home/u' }),
    join('/home/u', '.local', 'state', 'skylight', 'ssh'),
  );
  // 旧名 IO_WORKBENCH_HOME 的既有回退仍有效；空白 SKYLIGHT_HOME 按未设置处理。
  assert.equal(
    resolveSshDataDirectory({
      env: { SKYLIGHT_HOME: '   ', IO_WORKBENCH_HOME: '/tmp/old-home' },
      platform: 'linux',
      home: '/home/u',
    }),
    join('/tmp/old-home', 'ssh'),
  );
  assert.equal(
    hostStorageBase({ env: { SKYLIGHT_HOME: '  ' }, platform: 'win32', home: 'C:/Users/u' }),
    join('C:/Users/u', 'AppData', 'Local'),
  );
});

test('createSshStorage default dataDir follows SKYLIGHT_HOME and ignores DSH_HOME', async (t) => {
  const root = await workspace(t);
  const skyHome = join(root, 'sky');
  const dshHome = join(root, 'dsh');
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '..', 'host', 'ssh-storage.js')).href;
  const script = `import { createSshStorage } from ${JSON.stringify(moduleUrl)}; process.stdout.write(createSshStorage().guardFile);`;
  const spawned = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, SKYLIGHT_HOME: skyHome, DSH_HOME: dshHome },
    encoding: 'utf8',
  });
  assert.equal(spawned.status, 0, spawned.stderr);
  assert.equal(spawned.stdout, join(skyHome, 'ssh', 'command-guard.json'));
});

// ---------------------------------------------------------------- 迁移各分支

test('migration: fresh start is a no-op (no marker, no warnings, no new dirs)', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'absent');
  assert.equal(result.logs, 'absent');
  assert.equal(result.markerWritten, false);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(warnings, []);
  assert.equal(existsSync(newRoot), false, '没有旧数据时不创建新根');
  assert.equal(existsSync(resolveLegacyStorageRoot({ home })), false, '不创建旧源');
});

test('migration: legacy ssh and logs move by rename and the second run is silent', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  await seed(join(legacyRoot, 'other', 'keep.txt'), 'untouched');

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'renamed');
  assert.equal(result.logs, 'renamed');
  assert.equal(result.markerWritten, true);
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
  assert.equal(await readFile(join(legacyRoot, 'other', 'keep.txt'), 'utf8'), 'untouched', '迁移源以外的目录不碰');
  assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), true);

  const before = await snapshotTree(newRoot);
  const secondWarnings = [];
  const second = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.skipped, true);
  assert.equal(second.ssh, 'skipped');
  assert.equal(second.logs, 'skipped');
  assert.equal(second.markerWritten, false);
  assert.deepEqual(secondWarnings, []);
  assert.deepEqual(await snapshotTree(newRoot), before, '第二次启动不迁移、不改任何文件');
});

test('migration: cross-device fallback copies then deletes the legacy tree', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'copied');
  assert.equal(result.logs, 'copied');
  assert.equal(result.markerWritten, true);
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false, 'copy 成功后旧目录已删除');
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
  assert.deepEqual((await namesIn(newRoot)).filter((name) => name.includes('.migrating-')), [], 'staging 已清理');
});

test('migration: delete failure keeps the legacy copy and warns, then stays quiet', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');

  const legacyPrefix = `${legacyRoot}${sep}`;
  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    rm: async (target, options) => {
      if (target === legacyRoot || target.startsWith(legacyPrefix)) {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      return nodeRm(target, options);
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'copied-kept-legacy');
  assert.equal(result.logs, 'copied-kept-legacy');
  assert.equal(result.markerWritten, true);
  assert.ok(warnings.some((message) => message.includes('删除失败') && message.includes('旧副本保留')));
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}', '旧副本保留');

  const secondWarnings = [];
  const second = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.skipped, true);
  assert.deepEqual(secondWarnings, [], '第二次启动不再重复告警');
});

test('migration: both sides have data → warn, never overwrite or merge, legacy untouched, second run quiet', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{"old":{}}}');
  await seed(join(legacyRoot, 'logs', 'old-proj', 'sess', 'meta.json'), '{"sessionId":"old"}');
  await seed(join(newRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{"new":{}}}');
  await seed(join(newRoot, 'logs', 'new-proj', 'sess', 'meta.json'), '{"sessionId":"new"}');

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'conflict');
  assert.equal(result.logs, 'conflict');
  assert.equal(result.markerWritten, true);
  assert.equal(warnings.filter((message) => message.includes('同时有数据')).length, 2);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{"new":{}}}', '新根不被覆盖');
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{"old":{}}}', '旧源不动');
  assert.equal(await readFile(join(newRoot, 'logs', 'new-proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"new"}');
  assert.equal(await readFile(join(legacyRoot, 'logs', 'old-proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"old"}');
  assert.deepEqual(await readdir(join(newRoot, 'ssh')), ['ssh-profiles.json'], '不合并');

  const beforeNew = await snapshotTree(newRoot);
  const beforeLegacy = await snapshotTree(legacyRoot);
  const secondWarnings = [];
  const second = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.skipped, true);
  assert.equal(second.markerWritten, false);
  assert.deepEqual(secondWarnings, [], '冲突只告警一次');
  assert.deepEqual(await snapshotTree(newRoot), beforeNew);
  assert.deepEqual(await snapshotTree(legacyRoot), beforeLegacy);
});

test('migration: same path (SKYLIGHT_HOME points at the legacy root) is a no-op and never deletes', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: legacyRoot },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'same');
  assert.equal(result.logs, 'same');
  assert.equal(result.markerWritten, false);
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, STORAGE_MIGRATION_MARKER_FILE)), false, '同路径连标记都不写');
});

test('migration: an existing empty new directory is accepted as a migration target', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await mkdir(join(newRoot, 'ssh'), { recursive: true });

  const result = await migrateStorageRoot({ env: { SKYLIGHT_HOME: newRoot }, platform: 'linux', home });
  assert.equal(result.ssh, 'renamed');
  assert.equal(result.logs, 'absent');
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
});

test('migration: copy failure rolls back only its staging dir and leaves the legacy tree intact', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    cp: async (from, to) => {
      // 模拟复制到一半失败：staging 里已经落了半成品文件，迁移必须把它回滚掉。
      await mkdir(to, { recursive: true });
      await writeFile(join(to, 'partial.tmp'), 'half-copied');
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'failed');
  assert.equal(result.logs, 'absent');
  assert.equal(result.markerWritten, false);
  assert.ok(warnings.some((message) => message.includes('迁移失败')));
  assert.equal(existsSync(join(newRoot, 'ssh')), false, '半成品目标不存在');
  assert.deepEqual((await namesIn(newRoot)).filter((name) => name.includes('.migrating-')), [], 'staging 已回滚清理');
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}', '旧源完整保留');
  assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), false, '失败不写标记，下次重试');
});

test('migration: copy failure rollback never deletes a target created by another process', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  const targetSsh = join(newRoot, 'ssh');

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    cp: async (from, to) => {
      // 复制期间另一进程已经把 target 落好了（完整数据）；我们的 copy 失败只该清自己的 staging。
      await seed(join(targetSsh, 'ssh-profiles.json'), '{"version":1,"projects":{"other":{}}}');
      await mkdir(to, { recursive: true });
      await writeFile(join(to, 'partial.tmp'), 'half-copied');
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'failed');
  assert.equal(result.markerWritten, false);
  assert.equal(
    await readFile(join(targetSsh, 'ssh-profiles.json'), 'utf8'),
    '{"version":1,"projects":{"other":{}}}',
    '另一进程已落好的 target 绝不能被回滚删掉',
  );
  assert.deepEqual((await namesIn(newRoot)).filter((name) => name.includes('.migrating-')), [], 'staging 已清理');
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
});

test('migration: partial failure (ssh moved, logs failed) leaves a clear state and retries cleanly', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const legacyLogs = join(legacyRoot, 'logs');

  const warnings = [];
  const first = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: async (from, to) => {
      if (from === legacyLogs) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return nodeRename(from, to);
    },
    cp: async (from, to, options) => {
      if (from === legacyLogs) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return nodeCp(from, to, options);
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(first.ssh, 'renamed');
  assert.equal(first.logs, 'failed');
  assert.equal(first.markerWritten, false, '部分失败不写标记');
  assert.ok(warnings.some((message) => message.includes('部分完成')));
  assert.equal(existsSync(join(newRoot, 'ssh', 'ssh-profiles.json')), true);
  assert.equal(existsSync(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json')), true, '失败的那份旧源不动');

  const secondWarnings = [];
  const second = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.ssh, 'absent');
  assert.equal(second.logs, 'renamed');
  assert.equal(second.markerWritten, true);
  assert.deepEqual(secondWarnings, []);
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
});

test('migration: DSH_HOME is ignored as a legacy source; only ~/.dsh/storages/io-workbench is touched', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  const dshHome = join(root, 'dsh-home');
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(dshHome, 'storages', 'io-workbench', 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{"dsh":{}}}');

  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot, DSH_HOME: dshHome },
    platform: 'linux',
    home,
  });
  assert.equal(result.ssh, 'renamed');
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(
    await readFile(join(dshHome, 'storages', 'io-workbench', 'ssh', 'ssh-profiles.json'), 'utf8'),
    '{"version":1,"projects":{"dsh":{}}}',
    'DSH_HOME 下的旧线索原样不动',
  );
});

test('migration: platform default root (LOCALAPPDATA/skylight) is derived from env/home/platform', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const localAppData = join(root, 'LocalAppData');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');

  const result = await migrateStorageRoot({
    env: { LOCALAPPDATA: localAppData },
    platform: 'win32',
    home,
  });
  assert.equal(result.ssh, 'renamed');
  assert.equal(result.newRoot, join(localAppData, 'skylight'));
  assert.equal(existsSync(join(localAppData, 'skylight', 'ssh', 'ssh-profiles.json')), true);
});

test('migration: an empty legacy directory is ignored (no move, no marker, no warnings)', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await mkdir(join(legacyRoot, 'ssh'), { recursive: true });
  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'absent');
  assert.equal(result.logs, 'absent');
  assert.equal(result.markerWritten, false);
  assert.deepEqual(warnings, []);
  assert.equal(existsSync(join(legacyRoot, 'ssh')), true, '空旧目录不删');
  assert.equal(existsSync(newRoot), false, '不创建新根');
});

test('migration: a file at the new location is failed (no marker) and retried after fixing', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  const targetSsh = join(newRoot, 'ssh');
  await seed(targetSsh, 'i am a file');

  const firstWarnings = [];
  const first = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => firstWarnings.push(message),
  });
  assert.equal(first.ssh, 'failed');
  assert.equal(first.logs, 'absent');
  assert.equal(first.skipped, false);
  assert.equal(first.markerWritten, false, '新位置是文件不写幂等标记');
  assert.ok(firstWarnings.some((message) => message.includes('不可用')));
  assert.equal(await readFile(targetSsh, 'utf8'), 'i am a file', '不覆盖占位文件');
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), false);

  // 第二次启动必须重试（仍告警），不能因为写过标记就静默跳过。
  const secondWarnings = [];
  const second = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.skipped, false);
  assert.equal(second.ssh, 'failed');
  assert.equal(second.markerWritten, false);
  assert.ok(secondWarnings.some((message) => message.includes('不可用')));

  // 清掉占位文件后，下一次启动能正常迁移。
  await rm(targetSsh, { force: true });
  const third = await migrateStorageRoot({ env: { SKYLIGHT_HOME: newRoot }, platform: 'linux', home });
  assert.equal(third.ssh, 'renamed');
  assert.equal(third.markerWritten, true);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
});

test('migration: stat failure on the new location is failed (no marker) and retried', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  const targetSsh = join(newRoot, 'ssh');
  const statUnreadable = async (target) => {
    if (target === targetSsh) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return stat(target);
  };

  const firstWarnings = [];
  const first = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    stat: statUnreadable,
    warn: (message) => firstWarnings.push(message),
  });
  assert.equal(first.ssh, 'failed');
  assert.equal(first.skipped, false);
  assert.equal(first.markerWritten, false);
  assert.ok(firstWarnings.some((message) => message.includes('不可用') && message.includes('unknown')));
  assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), false);
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');

  const secondWarnings = [];
  const second = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    stat: statUnreadable,
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.skipped, false);
  assert.equal(second.ssh, 'failed');
  assert.ok(secondWarnings.some((message) => message.includes('不可用')));

  const third = await migrateStorageRoot({ env: { SKYLIGHT_HOME: newRoot }, platform: 'linux', home });
  assert.equal(third.ssh, 'renamed');
  assert.equal(third.markerWritten, true);
});

test('migration: corrupt / wrong-version / wrong-shape markers are treated as not migrated', async (t) => {
  const root = await workspace(t);
  const cases = [
    ['corrupt JSON', '{not json'],
    ['array shape', '[]'],
    ['wrong version', JSON.stringify({ version: 999, doneAt: 1, ssh: 'renamed', logs: 'renamed' })],
    ['missing fields', JSON.stringify({ version: 1, doneAt: 1 })],
  ];
  for (const [index, [label, markerText]] of cases.entries()) {
    const home = join(root, `home-${index}`);
    const newRoot = join(root, `sky-${index}`);
    const legacyRoot = resolveLegacyStorageRoot({ home });
    await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
    await seed(join(newRoot, STORAGE_MIGRATION_MARKER_FILE), markerText);
    const warnings = [];
    const result = await migrateStorageRoot({
      env: { SKYLIGHT_HOME: newRoot },
      platform: 'linux',
      home,
      warn: (message) => warnings.push(message),
    });
    assert.equal(result.skipped, false, `${label}: 不能静默跳过`);
    assert.equal(result.ssh, 'renamed', label);
    assert.deepEqual(warnings, [], label);
    const marker = JSON.parse(await readFile(join(newRoot, STORAGE_MIGRATION_MARKER_FILE), 'utf8'));
    assert.equal(marker.version, 1, `${label}: 标记被重写为合法版本`);
    assert.equal(marker.ssh, 'renamed', label);
    assert.equal(
      await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'),
      '{"version":1,"projects":{}}',
      label,
    );
  }
});

test('migration: marker write failure only warns; migrated data stays and the next start is quiet', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    writeFile: async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'renamed');
  assert.equal(result.markerWritten, false);
  assert.ok(warnings.some((message) => message.includes('标记文件写入失败')));
  assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), false);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);

  const secondWarnings = [];
  const second = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.skipped, false);
  assert.equal(second.ssh, 'absent');
  assert.equal(second.markerWritten, false);
  assert.deepEqual(secondWarnings, []);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
});

test('migration: SKYLIGHT_HOME symlink pointing at the legacy root is same-path no-op', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const link = join(root, 'sky-link');
  try {
    await symlink(legacyRoot, link);
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('symlink unavailable in this environment');
      return;
    }
    throw error;
  }

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: link },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'same');
  assert.equal(result.logs, 'same');
  assert.equal(result.markerWritten, false);
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, STORAGE_MIGRATION_MARKER_FILE)), false);
});

test('migration: a new root inside the legacy root is warned and skipped without moving or deleting', async (t) => {
  const root = await workspace(t);
  const cases = [
    ['inside legacy ssh', (legacy) => join(legacy, 'ssh')],
    ['inside legacy logs', (legacy) => join(legacy, 'logs')],
  ];
  for (const [index, [label, pickNewRoot]] of cases.entries()) {
    const home = join(root, `home-${index}`);
    const legacyRoot = resolveLegacyStorageRoot({ home });
    await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
    await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
    const newRoot = pickNewRoot(legacyRoot);
    const warnings = [];
    const result = await migrateStorageRoot({
      env: { SKYLIGHT_HOME: newRoot },
      platform: 'linux',
      home,
      warn: (message) => warnings.push(message),
    });
    assert.equal(result.ssh, 'overlap', label);
    assert.equal(result.logs, 'overlap', label);
    assert.equal(result.markerWritten, false, label);
    assert.ok(warnings.some((message) => message.includes('路径重叠')), label);
    assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}', label);
    assert.equal(
      await readFile(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'),
      '{"sessionId":"sess"}',
      label,
    );
    assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), false, label);
  }

  // symlink 指向旧源的子目录（legacyRoot/ssh）同样按 realpath 判定为重叠，不迁不删。
  const home = join(root, 'home-link');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  const nestedLink = join(root, 'ssh-link');
  try {
    await symlink(join(legacyRoot, 'ssh'), nestedLink);
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') return;
    throw error;
  }
  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: nestedLink },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'overlap');
  assert.equal(result.logs, 'overlap');
  assert.ok(warnings.some((message) => message.includes('路径重叠')));
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(existsSync(join(legacyRoot, 'ssh', STORAGE_MIGRATION_MARKER_FILE)), false);
});

test('migration: an ancestor storage root that does not overlap the legacy subdirectories migrates normally', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');

  // SKYLIGHT_HOME=$HOME 是旧根的祖先：目标 $HOME/{ssh,logs} 与旧源子目录不重叠，必须照常迁移。
  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: home },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'renamed');
  assert.equal(result.logs, 'renamed');
  assert.equal(result.markerWritten, true);
  assert.deepEqual(warnings, [], '非重叠祖先不应告警');
  assert.equal(await readFile(join(home, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(home, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
  assert.equal(existsSync(join(home, STORAGE_MIGRATION_MARKER_FILE)), true);
});

test('migration: an ancestor root whose target actually overlaps the legacy tree is still rejected', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  // 真正的祖先根：SKYLIGHT_HOME=$HOME（legacyRoot 在 $HOME 内），且 $HOME/ssh 经 symlink
  // 指回旧根——祖先方向只在这种目标与旧源子目录实际重叠时才拒绝。
  await mkdir(home, { recursive: true });
  try {
    await symlink(legacyRoot, join(home, 'ssh'));
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('symlink unavailable in this environment');
      return;
    }
    throw error;
  }

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: home },
    platform: 'linux',
    home,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.newRoot, home, 'SKYLIGHT_HOME 就是旧根的祖先目录');
  assert.equal(result.ssh, 'overlap', '目标与旧源 ssh 子目录实际重叠');
  assert.equal(result.logs, 'renamed', '不重叠的 logs 照常迁移');
  assert.equal(result.markerWritten, false);
  assert.ok(warnings.some((message) => message.includes('路径重叠') && message.includes('ssh')));
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}', '重叠侧旧源不动');
  assert.equal(await readFile(join(home, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
});

test('concurrency: ssh rename barrier adopts the other process migration without deleting data', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const legacySsh = join(legacyRoot, 'ssh');

  let signalAtRename;
  const atRename = new Promise((resolve) => { signalAtRename = resolve; });
  let releaseB;
  const gate = new Promise((resolve) => { releaseB = resolve; });
  const warningsB = [];
  const runB = migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => warningsB.push(message),
    rename: async (from, to) => {
      if (from === legacySsh) {
        signalAtRename();
        await gate;
      }
      return nodeRename(from, to);
    },
  });
  await atRename;

  const warningsA = [];
  const resultA = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => warningsA.push(message),
  });
  assert.equal(resultA.ssh, 'renamed');
  assert.equal(resultA.logs, 'renamed');
  assert.deepEqual(warningsA, []);

  releaseB();
  const resultB = await runB;
  assert.equal(resultB.ssh, 'completed-by-other');
  assert.equal(resultB.logs, 'absent');
  assert.equal(resultB.markerWritten, false);
  assert.deepEqual(warningsB, []);
  assert.deepEqual(resultB.warnings, []);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);

  const thirdWarnings = [];
  const third = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => thirdWarnings.push(message),
  });
  assert.equal(third.skipped, true);
  assert.deepEqual(thirdWarnings, []);
});

test('concurrency: logs rename barrier adopts the other process migration without deleting data', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const legacyLogs = join(legacyRoot, 'logs');

  let signalAtRename;
  const atRename = new Promise((resolve) => { signalAtRename = resolve; });
  let releaseB;
  const gate = new Promise((resolve) => { releaseB = resolve; });
  const warningsB = [];
  const runB = migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => warningsB.push(message),
    rename: async (from, to) => {
      if (from === legacyLogs) {
        signalAtRename();
        await gate;
      }
      return nodeRename(from, to);
    },
  });
  await atRename;

  const warningsA = [];
  const resultA = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    warn: (message) => warningsA.push(message),
  });
  assert.equal(resultA.ssh, 'absent', 'B 已经先迁走了 ssh');
  assert.equal(resultA.logs, 'renamed');
  assert.deepEqual(warningsA, []);

  releaseB();
  const resultB = await runB;
  assert.equal(resultB.ssh, 'renamed');
  assert.equal(resultB.logs, 'completed-by-other');
  assert.equal(resultB.markerWritten, false);
  assert.deepEqual(warningsB, []);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
});

test('concurrency: two cross-device migrations running together lose no data and warn nothing', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const base = {
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
  };
  const warnings1 = [];
  const warnings2 = [];
  const [first, second] = await Promise.all([
    migrateStorageRoot({ ...base, warn: (message) => warnings1.push(message) }),
    migrateStorageRoot({ ...base, warn: (message) => warnings2.push(message) }),
  ]);
  assert.deepEqual(warnings1, []);
  assert.deepEqual(warnings2, []);
  for (const status of [first.ssh, first.logs, second.ssh, second.logs]) {
    assert.ok(['copied', 'completed-by-other', 'absent'].includes(status), `unexpected status ${status}`);
  }
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
  assert.deepEqual((await namesIn(newRoot)).filter((name) => name.includes('.migrating-')), []);
  assert.equal(existsSync(join(newRoot, '.storage-root-migration.lock')), false, '锁文件已释放');
  const marker = JSON.parse(await readFile(join(newRoot, STORAGE_MIGRATION_MARKER_FILE), 'utf8'));
  assert.equal(marker.version, 1);
});

test('concurrency: the migration lock keeps a second process out of copy while it is held', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const legacySsh = join(legacyRoot, 'ssh');

  let signalACopy;
  const aInCopy = new Promise((resolve) => { signalACopy = resolve; });
  let releaseA;
  const aGate = new Promise((resolve) => { releaseA = resolve; });
  const warningsA = [];
  const runA = migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    cp: async (from, to, options) => {
      if (from === legacySsh) {
        signalACopy();
        await aGate;
      }
      return nodeCp(from, to, options);
    },
    warn: (message) => warningsA.push(message),
  });
  await aInCopy;

  let bCopyCalls = 0;
  let bPolls = 0;
  let signalBPolled;
  const bPolled = new Promise((resolve) => { signalBPolled = resolve; });
  let signalBCopy;
  const bInCopy = new Promise((resolve) => { signalBCopy = resolve; });
  const warningsB = [];
  const runB = migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    cp: async (from, to, options) => {
      bCopyCalls += 1;
      signalBCopy();
      return nodeCp(from, to, options);
    },
    sleep: async (ms) => {
      bPolls += 1;
      if (bPolls === 3) signalBPolled();
      await new Promise((resolve) => { setTimeout(resolve, ms); });
    },
    warn: (message) => warningsB.push(message),
  });
  try {
    const outcome = await raceSignal([bPolled.then(() => 'polled'), bInCopy.then(() => 'copied')]);
    assert.equal(
      outcome,
      'polled',
      outcome === 'copied' ? 'A 持锁期间 B 进入了 copy' : 'B 未进入锁等待',
    );
    assert.equal(bCopyCalls, 0, 'A 持锁期间 B 必须等待，不得进入 copy');
    const held = JSON.parse(await readFile(join(newRoot, STORAGE_LOCK_PATH_NAME), 'utf8'));
    assert.equal(held.pid, process.pid, '锁记录持有者 pid');
    assert.equal(typeof held.token, 'string', '锁记录 token');
  } finally {
    releaseA();
  }
  const [resultA, resultB] = await Promise.all([runA, runB]);
  assert.deepEqual(warningsA, []);
  assert.deepEqual(warningsB, []);
  assert.equal(resultA.ssh, 'copied');
  assert.equal(resultA.logs, 'copied');
  for (const status of [resultB.ssh, resultB.logs]) {
    assert.ok(['copied', 'completed-by-other', 'absent'].includes(status), `unexpected status ${status}`);
  }
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
  assert.deepEqual((await namesIn(newRoot)).filter((name) => name.includes('.migrating-')), []);
  assert.equal(existsSync(join(newRoot, STORAGE_LOCK_PATH_NAME)), false, '锁文件最终已释放');
});

test('concurrency: a lock left by a dead process is cleaned immediately (no 30s wait)', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  // mtime 是新的：旧实现会一直等到 10s 等待上限；按 pid 存活判断应立刻接手。
  await writeLockRecord(newRoot, { pid: findDeadPid(), token: 'dead-owner', startedAt: Date.now() });

  const started = Date.now();
  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'copied');
  assert.equal(result.logs, 'copied');
  assert.equal(result.markerWritten, true);
  assert.deepEqual(warnings, []);
  assert.ok(Date.now() - started < 2_000, '死锁应立即清理，不走满等待上限');
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(existsSync(join(newRoot, STORAGE_LOCK_PATH_NAME)), false);
});

test('concurrency: a dead lock is cleaned once by two waiters starting together', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  await writeLockRecord(newRoot, { pid: findDeadPid(), token: 'dead-shared', startedAt: Date.now() });

  const base = {
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
  };
  const warnings1 = [];
  const warnings2 = [];
  const [first, second] = await Promise.all([
    migrateStorageRoot({ ...base, warn: (message) => warnings1.push(message) }),
    migrateStorageRoot({ ...base, warn: (message) => warnings2.push(message) }),
  ]);
  assert.deepEqual(warnings1, []);
  assert.deepEqual(warnings2, []);
  for (const status of [first.ssh, first.logs, second.ssh, second.logs]) {
    assert.ok(['copied', 'completed-by-other', 'absent'].includes(status), `unexpected status ${status}`);
  }
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
  assert.deepEqual(
    (await namesIn(newRoot)).filter((name) => name.includes('.migrating-') || name.includes('.stale-')),
    [],
    '没有 staging 或退役锁残渣',
  );
  assert.equal(existsSync(join(newRoot, STORAGE_LOCK_PATH_NAME)), false);
  const marker = JSON.parse(await readFile(join(newRoot, STORAGE_MIGRATION_MARKER_FILE), 'utf8'));
  assert.equal(marker.version, 1);
});

test('concurrency: failing to clean a dead lock reports failed instead of throwing', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  await writeLockRecord(newRoot, { pid: findDeadPid(), token: 'dead-readonly', startedAt: Date.now() });
  // Windows 和特权用户下 chmod 不保证拒绝 rename。锁独立于数据迁移钩子，只拦截退役。
  const lockPath = join(newRoot, STORAGE_LOCK_PATH_NAME);
  const originalRename = fsPromises.rename;
  const rename = t.mock.method(fsPromises, 'rename', async (from, to) => {
    if (from === lockPath && to.startsWith(`${lockPath}.stale-`)) {
      throw Object.assign(new Error('access denied'), { code: 'EACCES' });
    }
    return originalRename(from, to);
  });
  try {
    syncBuiltinESMExports();
    const warnings = [];
    const result = await migrateStorageRoot({
      env: { SKYLIGHT_HOME: newRoot },
      platform: 'linux',
      home,
      rename: exdevOnLegacy(legacyRoot),
      lockWaitMs: 300,
      warn: (message) => warnings.push(message),
    });
    assert.equal(result.ssh, 'failed', '清理失败按 failed 返回而不是抛错');
    assert.equal(result.logs, 'failed');
    assert.equal(result.markerWritten, false);
    assert.ok(warnings.some((message) => message.includes('清理失效迁移锁失败') && message.includes('EACCES')));
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).token, 'dead-readonly');
    assert.deepEqual(await readdir(newRoot), [STORAGE_LOCK_PATH_NAME]);
    assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
    assert.equal(await readFile(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
});

test('concurrency: a corrupt lock only goes stale by mtime', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await mkdir(newRoot, { recursive: true });
  const lockPath = join(newRoot, STORAGE_LOCK_PATH_NAME);
  await writeFile(lockPath, '{not json', 'utf8');
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);

  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
  });
  assert.equal(result.ssh, 'copied');
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(existsSync(lockPath), false);
});

test('concurrency: waiting on a live lock holder times out, warns, keeps legacy and writes no marker', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  // 持锁 pid 活着（本进程）：等待方只能等到自己的上限，绝不能抢锁。
  await writeLockRecord(newRoot, { pid: process.pid, token: 'live-holder', startedAt: Date.now() });

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    lockWaitMs: 120,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'failed');
  assert.equal(result.logs, 'failed');
  assert.equal(result.markerWritten, false);
  assert.equal(warnings.filter((message) => message.includes('等待迁移锁超时')).length, 2);
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), false, '超时不写标记，下次重试');
  assert.equal(existsSync(join(newRoot, STORAGE_LOCK_PATH_NAME)), true, '活着的持有者的锁不被删除');
});

test('concurrency: a live holder is never stolen, even when its lock mtime is older than 30s', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const lockPath = join(newRoot, STORAGE_LOCK_PATH_NAME);
  // 模拟 copy 超过 30s 的持锁者：mtime 很旧，但进程还活着（本进程）。
  await writeLockRecord(newRoot, { pid: process.pid, token: 'long-copy', startedAt: Date.now() - 60_000 });
  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);

  const warnings = [];
  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    lockWaitMs: 80,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.ssh, 'failed');
  assert.equal(result.markerWritten, false);
  assert.equal(warnings.filter((message) => message.includes('等待迁移锁超时')).length, 2);
  assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).token, 'long-copy', 'mtime 旧也不能抢活进程的锁');
});

test('concurrency: lock release never deletes a lock taken over by another owner', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const legacySsh = join(legacyRoot, 'ssh');
  const lockPath = join(newRoot, STORAGE_LOCK_PATH_NAME);
  let takeoverRecord = null;

  const result = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    lockWaitMs: 100,
    cp: async (from, to, options) => {
      if (from === legacySsh) {
        const record = JSON.parse(await readFile(lockPath, 'utf8'));
        assert.equal(record.pid, process.pid);
        assert.equal(typeof record.token, 'string');
        // copy 期间锁被“另一个进程”接管：原持有者释放时不得删掉它。
        takeoverRecord = { pid: process.pid, token: 'someone-else', startedAt: Date.now() };
        await writeFile(lockPath, JSON.stringify(takeoverRecord), 'utf8');
      }
      return nodeCp(from, to, options);
    },
  });
  assert.equal(result.ssh, 'copied');
  assert.equal(result.logs, 'failed', '锁已被他人持有，logs 侧等到上限后跳过');
  assert.equal(existsSync(lockPath), true, '归属已变，发布方不得删除别人的锁');
  assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), takeoverRecord);
  await rm(lockPath, { force: true });
});

test('migration: unreadable legacy or target directories fail without writing a marker', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  const legacySsh = join(legacyRoot, 'ssh');

  const legacyWarnings = [];
  const legacyUnreadable = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    readdir: async (target) => {
      if (target === legacySsh) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return readdir(target);
    },
    warn: (message) => legacyWarnings.push(message),
  });
  assert.equal(legacyUnreadable.ssh, 'failed');
  assert.equal(legacyUnreadable.markerWritten, false);
  assert.ok(legacyWarnings.some((message) => message.includes('不可读') && message.includes('unreadable')));
  assert.equal(await readFile(join(legacySsh, 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');

  const targetRoot = join(root, 'sky-2');
  const targetSsh = join(targetRoot, 'ssh');
  await mkdir(targetSsh, { recursive: true });
  const targetWarnings = [];
  const targetUnreadable = await migrateStorageRoot({
    env: { SKYLIGHT_HOME: targetRoot },
    platform: 'linux',
    home,
    readdir: async (target) => {
      if (target === targetSsh) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return readdir(target);
    },
    warn: (message) => targetWarnings.push(message),
  });
  assert.equal(targetUnreadable.ssh, 'failed');
  assert.equal(targetUnreadable.markerWritten, false);
  assert.ok(targetWarnings.some((message) => message.includes('不可用') && message.includes('unreadable')));
  assert.equal(existsSync(join(targetRoot, STORAGE_MIGRATION_MARKER_FILE)), false);
});

test('migration: a disabled side never gets a global completion marker, so a default start still migrates it', async (t) => {
  for (const direction of ['ssh', 'logs']) {
    const root = await workspace(t);
    const home = join(root, 'home');
    const newRoot = join(root, 'sky');
    const legacyRoot = resolveLegacyStorageRoot({ home });
    await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
    await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');

    const warnings = [];
    const first = await migrateStorageRoot({
      env: { SKYLIGHT_HOME: newRoot },
      platform: 'linux',
      home,
      migrateSsh: direction !== 'ssh',
      migrateLogs: direction !== 'logs',
      warn: (message) => warnings.push(message),
    });
    const other = direction === 'ssh' ? 'logs' : 'ssh';
    assert.equal(first[direction], 'disabled', direction);
    assert.equal(first[other], 'renamed', direction);
    assert.equal(first.markerWritten, false, `${direction}: 单侧 disabled 不写整体标记`);
    assert.deepEqual(warnings, []);
    assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), false, direction);
    assert.equal(existsSync(join(legacyRoot, direction)), true, `${direction}: disabled 侧旧源不动`);

    // 默认启动补迁 disabled 的那一侧；已迁侧不重复迁移、不误报冲突。
    const secondWarnings = [];
    const second = await migrateStorageRoot({
      env: { SKYLIGHT_HOME: newRoot },
      platform: 'linux',
      home,
      warn: (message) => secondWarnings.push(message),
    });
    assert.equal(second[direction], 'renamed', `${direction}: 默认启动补迁`);
    assert.equal(second[other], 'absent', `${direction}: 已迁侧不重复迁移`);
    assert.equal(second.markerWritten, true, direction);
    assert.deepEqual(secondWarnings, [], `${direction}: 补迁不应告警`);
    assert.equal(existsSync(join(legacyRoot, direction)), false, direction);
    assert.equal(
      await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'),
      '{"version":1,"projects":{}}',
      `${direction}: ssh 数据完整`,
    );
    assert.equal(
      await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'),
      '{"sessionId":"sess"}',
      `${direction}: logs 数据完整`,
    );
  }
});

test('concurrency: the promote→delete window ends as completed-by-other, not a false conflict', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  const legacySsh = join(legacyRoot, 'ssh');

  let signalAtRm;
  const atRm = new Promise((resolve) => { signalAtRm = resolve; });
  let releaseRm;
  const rmGate = new Promise((resolve) => { releaseRm = resolve; });
  const warningsA = [];
  const runA = migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    rename: exdevOnLegacy(legacyRoot),
    rm: async (target, options) => {
      if (target === legacySsh) {
        signalAtRm();
        await rmGate;
      }
      return nodeRm(target, options);
    },
    warn: (message) => warningsA.push(message),
  });
  await atRm;
  // A 已 promote、持锁、尚未删旧源：正是会误报冲突的窗口。
  assert.equal(existsSync(join(newRoot, 'ssh', 'ssh-profiles.json')), true);
  assert.equal(existsSync(join(legacySsh, 'ssh-profiles.json')), true);
  assert.equal(existsSync(join(newRoot, STORAGE_LOCK_PATH_NAME)), true);

  let bPolls = 0;
  let signalBPolled;
  const bPolled = new Promise((resolve) => { signalBPolled = resolve; });
  const warningsB = [];
  const runB = migrateStorageRoot({
    env: { SKYLIGHT_HOME: newRoot },
    platform: 'linux',
    home,
    sleep: async (ms) => {
      bPolls += 1;
      if (bPolls === 2) signalBPolled();
      await new Promise((resolve) => { setTimeout(resolve, ms); });
    },
    warn: (message) => warningsB.push(message),
  });
  try {
    const outcome = await raceSignal([bPolled.then(() => 'polled'), runB.then(() => 'finished')]);
    assert.equal(
      outcome,
      'polled',
      outcome === 'finished' ? 'B 没等迁移锁就结束（窗口内会误报冲突）' : 'B 未进入锁等待',
    );
  } finally {
    releaseRm();
  }
  const [resultA, resultB] = await Promise.all([runA, runB]);
  assert.equal(resultA.ssh, 'copied');
  assert.deepEqual(warningsA, []);
  assert.equal(resultB.ssh, 'completed-by-other', '窗口内按另一进程已完成收尾');
  assert.deepEqual(warningsB, [], '不得误报“同时有数据”冲突');
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(existsSync(join(legacySsh)), false);
  assert.deepEqual((await namesIn(newRoot)).filter((name) => name.includes('.migrating-')), []);
  assert.equal(existsSync(join(newRoot, STORAGE_LOCK_PATH_NAME)), false);
});

// ---------------------------------------------------------------- 真实调用点

test('call site app/main.mjs: storageMigration runs once before U6 migrate and acquire, with env/home/platform/warn', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const env = { SKYLIGHT_HOME: join(root, 'sky'), HOME: home, USERPROFILE: home };
  const order = [];
  const calls = [];
  const warnings = [];
  const warn = (message) => warnings.push(message);
  const host = await createMainHost({
    directory: join(root, 'host'),
    env,
    home,
    shellMode: 'never',
    migrate: async () => { order.push('migrate'); return { warnings: [] }; },
    launcherMigration: null,
    storageMigration: async (arg) => { order.push('storageMigration'); calls.push(arg); },
    acquire: async () => {
      order.push('acquire');
      return { ok: false, error: { code: 'host/start-failed', message: 'stop after acquire' } };
    },
    warn,
  });
  assert.deepEqual(order, ['storageMigration', 'migrate', 'acquire']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].env, env);
  assert.equal(calls[0].home, home);
  assert.equal(calls[0].platform, process.platform);
  assert.equal(calls[0].warn, warn);
  assert.equal(host.state, 'error');
  assert.deepEqual(warnings, []);
});

test('call site app/main.mjs: explicit dataDir/logsDir skips storage migration (never touches real ~/.dsh)', async (t) => {
  const root = await workspace(t);
  let called = 0;
  const host = await createMainHost({
    directory: join(root, 'host'),
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
    shellMode: 'never',
    migrate: async () => ({ warnings: [] }),
    launcherMigration: null,
    storageMigration: async () => { called += 1; },
    acquire: async () => {
      return { ok: false, error: { code: 'host/start-failed', message: 'stop after acquire' } };
    },
    warn: () => {},
  });
  assert.equal(called, 0);
  assert.equal(host.state, 'error');
});

test('call site app/main.mjs: one explicit directory migrates only the other default directory', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const env = { SKYLIGHT_HOME: join(root, 'sky'), HOME: home, USERPROFILE: home };

  const callsWithDataDir = [];
  await createMainHost({
    directory: join(root, 'host-1'),
    env,
    home,
    dataDir: join(root, 'data'),
    shellMode: 'never',
    migrate: async () => ({ warnings: [] }),
    launcherMigration: null,
    storageMigration: async (arg) => { callsWithDataDir.push(arg); },
    acquire: async () => ({ ok: false, error: { code: 'host/start-failed', message: 'stop after acquire' } }),
    warn: () => {},
  });
  assert.equal(callsWithDataDir.length, 1);
  assert.equal(callsWithDataDir[0].migrateSsh, false);
  assert.equal(callsWithDataDir[0].migrateLogs, true);

  const callsWithLogsDir = [];
  await createMainHost({
    directory: join(root, 'host-2'),
    env,
    home,
    logsDir: join(root, 'logs'),
    shellMode: 'never',
    migrate: async () => ({ warnings: [] }),
    launcherMigration: null,
    storageMigration: async (arg) => { callsWithLogsDir.push(arg); },
    acquire: async () => ({ ok: false, error: { code: 'host/start-failed', message: 'stop after acquire' } }),
    warn: () => {},
  });
  assert.equal(callsWithLogsDir.length, 1);
  assert.equal(callsWithLogsDir[0].migrateSsh, true);
  assert.equal(callsWithLogsDir[0].migrateLogs, false);
});

test('call site app/main.mjs: only the default logs directory is migrated when dataDir is explicit', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const env = {
    SKYLIGHT_HOME: newRoot,
    HOME: home,
    USERPROFILE: home,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const warnings = [];
  const host = await createMainHost({
    directory: join(newRoot, 'skylight'),
    env,
    home,
    dataDir: join(root, 'explicit-data'),
    shellMode: 'never',
    services: null,
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    spawnShell: () => assert.fail('--shell=never 不许起壳'),
    warn: (message) => warnings.push(message),
  });
  t.after(() => host.dispose());
  assert.equal(host.state, 'running');
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
  assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}', '显式 dataDir 时不迁 ssh 旧源');
  assert.equal(existsSync(join(newRoot, 'ssh')), false);
});

test('call site app/main.mjs: only the default ssh directory is migrated when logsDir is explicit', async (t) => {
  const root = await workspace(t);
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const env = {
    SKYLIGHT_HOME: newRoot,
    HOME: home,
    USERPROFILE: home,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');
  const warnings = [];
  const host = await createMainHost({
    directory: join(newRoot, 'skylight'),
    env,
    home,
    logsDir: join(root, 'explicit-logs'),
    shellMode: 'never',
    services: null,
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    spawnShell: () => assert.fail('--shell=never 不许起壳'),
    warn: (message) => warnings.push(message),
  });
  t.after(() => host.dispose());
  assert.equal(host.state, 'running');
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(await readFile(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}', '显式 logsDir 时不迁 logs 旧源');
  assert.equal(existsSync(join(newRoot, 'logs')), false);
});

test('call site app/main.mjs: a thrown storageMigration only warns and startup continues to acquire', async (t) => {
  const root = await workspace(t);
  const order = [];
  const warnings = [];
  const host = await createMainHost({
    directory: join(root, 'host'),
    env: { SKYLIGHT_HOME: join(root, 'sky') },
    home: join(root, 'home'),
    shellMode: 'never',
    migrate: async () => ({ warnings: [] }),
    launcherMigration: null,
    storageMigration: async () => {
      order.push('storageMigration');
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    },
    acquire: async () => {
      order.push('acquire');
      return { ok: false, error: { code: 'host/start-failed', message: 'stop after acquire' } };
    },
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(order, ['storageMigration', 'acquire']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EACCES/);
  assert.equal(host.state, 'error');
});

test('integration: real createMainHost startup still runs when migration fails (warns only)', async (t) => {
  const root = await workspace(t, 'storage-root-failure-');
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const env = {
    SKYLIGHT_HOME: newRoot,
    HOME: home,
    USERPROFILE: home,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
  const legacyRoot = resolveLegacyStorageRoot({ home });
  // 旧源 ssh 位置被一个普通文件占着：迁移失败，但主机必须照常起来。
  await seed(join(legacyRoot, 'ssh'), 'not a directory');

  const warnings = [];
  const host = await createMainHost({
    directory: join(newRoot, 'skylight'),
    env,
    home,
    shellMode: 'never',
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    spawnShell: () => assert.fail('--shell=never 不许起壳'),
    warn: (message) => warnings.push(message),
  });
  t.after(() => host.dispose());
  assert.equal(host.state, 'running');
  assert.ok(warnings.some((message) => message.includes('不是目录')));
  assert.equal(host.logArchive.directory, join(newRoot, 'logs'));
  assert.equal(await readFile(join(legacyRoot, 'ssh'), 'utf8'), 'not a directory', '失败时旧源原样保留');
  assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), false, '失败不写标记');
});

test('integration: real createMainHost startup migrates legacy data before building services', async (t) => {
  const root = await workspace(t, 'storage-root-main-');
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const env = {
    SKYLIGHT_HOME: newRoot,
    HOME: home,
    USERPROFILE: home,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{}}');
  await seed(join(legacyRoot, 'logs', 'proj', 'sess', 'meta.json'), '{"sessionId":"sess"}');

  const warnings = [];
  const host = await createMainHost({
    directory: join(newRoot, 'skylight'),
    env,
    home,
    shellMode: 'never',
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    spawnShell: () => assert.fail('--shell=never 不许起壳'),
    warn: (message) => warnings.push(message),
  });
  t.after(() => host.dispose());
  assert.equal(host.state, 'running');
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{}}');
  assert.equal(await readFile(join(newRoot, 'logs', 'proj', 'sess', 'meta.json'), 'utf8'), '{"sessionId":"sess"}');
  assert.equal(existsSync(join(legacyRoot, 'ssh')), false);
  assert.equal(existsSync(join(legacyRoot, 'logs')), false);
  assert.equal(host.logArchive.directory, join(newRoot, 'logs'), '真实 services 用的是迁移后的新日志根');
  assert.deepEqual(
    await host.profiles.list({ projectKey: 'uncategorized' }),
    { profiles: [], hostKeyChanges: [], hostKeyPolicy: 'dev-auto' },
    '真实档案服务读的是迁移后的新 SSH 目录',
  );
  assert.equal(existsSync(join(newRoot, STORAGE_MIGRATION_MARKER_FILE)), true);
});

test('integration: real createMainHost startup warns on conflict, keeps both sides, and is silent next start', async (t) => {
  const root = await workspace(t, 'storage-root-conflict-');
  const home = join(root, 'home');
  const newRoot = join(root, 'sky');
  const env = {
    SKYLIGHT_HOME: newRoot,
    HOME: home,
    USERPROFILE: home,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
  const legacyRoot = resolveLegacyStorageRoot({ home });
  await seed(join(legacyRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{"legacy":{}}}');
  await seed(join(newRoot, 'ssh', 'ssh-profiles.json'), '{"version":1,"projects":{"current":{}}}');

  const start = async () => {
    const warnings = [];
    const host = await createMainHost({
      directory: join(newRoot, 'skylight'),
      env,
      home,
      shellMode: 'never',
      launcherMigration: null,
      acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
      listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
      spawnShell: () => assert.fail('--shell=never 不许起壳'),
      warn: (message) => warnings.push(message),
    });
    return { host, warnings };
  };

  const first = await start();
  try {
    assert.equal(first.host.state, 'running');
    assert.ok(first.warnings.some((message) => message.includes('同时有数据')));
    assert.equal(await readFile(join(newRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{"current":{}}}');
    assert.equal(await readFile(join(legacyRoot, 'ssh', 'ssh-profiles.json'), 'utf8'), '{"version":1,"projects":{"legacy":{}}}');
  } finally {
    await first.host.dispose();
  }

  const second = await start();
  try {
    assert.equal(second.host.state, 'running');
    assert.deepEqual(second.warnings, [], '冲突只告警一次，第二次启动不再告警');
  } finally {
    await second.host.dispose();
  }
});

test('call site app/services.mjs: default logsDir resolves under SKYLIGHT_HOME, not DSH_HOME', async (t) => {
  const root = await workspace(t);
  const skyHome = join(root, 'sky');
  const warnings = [];
  const services = createHostServices({
    env: { SKYLIGHT_HOME: skyHome, DSH_HOME: join(root, 'dsh-home') },
    dataDir: join(root, 'data'),
    warn: (message) => warnings.push(message),
  });
  t.after(() => services.dispose());
  assert.equal(services.logs.archive.directory, join(skyHome, 'logs'));
  assert.equal(services.logs.archive.directory.includes('.dsh'), false);
});
