import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  migrateLauncherPrefs,
  resolveLauncherPrefsFile,
  resolveLegacyLauncherPrefsFile,
} from '../app/migrate.mjs';
import {
  hostStorageBase,
  pipePathFor,
  resolveStableDiscoveryDirectory,
} from '../app/announce.mjs';
import { PRODUCT_NAME, createElectronShell, migrateUserDataDirectory } from '../shell/main.mjs';
import { createMainHost } from '../app/main.mjs';

/**
 * 改名 Skylight 的迁移与环境变量回退：
 * - CLI 启动器偏好 `launcher.json`（旧 `dsh-serial-log` → 新 `skylight-cli`）；
 * - Electron userData（旧 `dsh-pane` → 新 `Skylight`）；
 * - `SKYLIGHT_HOME` / 旧 `IO_WORKBENCH_HOME` 回退；
 * - 新路径/管道名。
 *
 * 迁移用例走真实临时目录（rename/copy 是真事）；失败分支用注入 fs 模拟。
 */

async function workspace(t, prefix = 'skylight-migrate-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// ---------------------------------------------------------------- 路径口径

test('launcher prefs paths: Windows uses LOCALAPPDATA, other platforms use home', () => {
  const winEnv = { LOCALAPPDATA: 'C:/Users/me/AppData/Local', HOME: '/home/me' };
  assert.equal(
    resolveLauncherPrefsFile({ env: winEnv, platform: 'win32' }),
    join('C:/Users/me/AppData/Local', 'skylight-cli', 'launcher.json'),
  );
  assert.equal(
    resolveLegacyLauncherPrefsFile({ env: winEnv, platform: 'win32' }),
    join('C:/Users/me/AppData/Local', 'dsh-serial-log', 'launcher.json'),
  );
  assert.equal(
    resolveLauncherPrefsFile({ env: { HOME: '/home/me' }, platform: 'linux' }),
    join('/home/me', '.skylight-cli', 'launcher.json'),
  );
  assert.equal(
    resolveLegacyLauncherPrefsFile({ env: { HOME: '/home/me' }, platform: 'linux' }),
    join('/home/me', '.dsh-serial-log', 'launcher.json'),
  );
  // Windows 没设 LOCALAPPDATA 时退到 home/AppData/Local。
  assert.equal(
    resolveLauncherPrefsFile({ env: { HOME: '/home/me' }, platform: 'win32' }),
    join('/home/me', 'AppData', 'Local', 'skylight-cli', 'launcher.json'),
  );
});

test('runtime paths: host dir, pipe, discovery directory use Skylight names', () => {
  const home = '/home/me';
  const id = createHash('sha256').update(home, 'utf8').digest('hex').slice(0, 12);
  assert.equal(pipePathFor({ platform: 'win32', home }), `\\\\.\\pipe\\skylight.${id}`);
  assert.equal(pipePathFor({ platform: 'linux', home }), join(tmpdir(), `skylight.${id}.sock`));
  assert.equal(pipePathFor({ platform: 'win32', home, instance: 't1' }), `\\\\.\\pipe\\skylight.${id}.t1`);
  assert.equal(
    resolveStableDiscoveryDirectory({ env: { LOCALAPPDATA: 'C:/Local' }, platform: 'win32', home }),
    join('C:/Local', 'skylight-cli'),
  );
  assert.equal(
    resolveStableDiscoveryDirectory({ env: { XDG_RUNTIME_DIR: '/run/user/1' }, platform: 'linux', home }),
    join('/run/user/1', 'skylight-cli'),
  );
  assert.equal(
    resolveStableDiscoveryDirectory({ env: {}, platform: 'linux', home }),
    join(home, '.local', 'state', 'skylight-cli'),
  );
});

// ---------------------------------------------------------------- 环境变量回退

test('env: SKYLIGHT_HOME is primary, IO_WORKBENCH_HOME is legacy fallback', () => {
  assert.equal(hostStorageBase({ env: { SKYLIGHT_HOME: 'C:/new' }, platform: 'win32', home: '/h' }), 'C:/new');
  assert.equal(hostStorageBase({ env: { IO_WORKBENCH_HOME: 'C:/old' }, platform: 'win32', home: '/h' }), 'C:/old');
  // 新名优先于旧名。
  assert.equal(
    hostStorageBase({ env: { SKYLIGHT_HOME: 'C:/new', IO_WORKBENCH_HOME: 'C:/old' }, platform: 'win32', home: '/h' }),
    'C:/new',
  );
  // 新名是空白串时按未设置处理，回退旧名。
  assert.equal(
    hostStorageBase({ env: { SKYLIGHT_HOME: '   ', IO_WORKBENCH_HOME: 'C:/old' }, platform: 'win32', home: '/h' }),
    'C:/old',
  );
  // 两个都没设：走平台默认（Windows %LOCALAPPDATA%；其它 $XDG_STATE_HOME / ~/.local/state）。
  assert.equal(hostStorageBase({ env: { LOCALAPPDATA: 'C:/Local' }, platform: 'win32', home: '/h' }), 'C:/Local');
  assert.equal(hostStorageBase({ env: { XDG_STATE_HOME: '/state' }, platform: 'linux', home: '/h' }), '/state');
  assert.equal(hostStorageBase({ env: {}, platform: 'linux', home: '/h' }), join('/h', '.local', 'state'));
});

// ---------------------------------------------------------------- launcher.json 迁移

test('launcher migration: moves launcher.json to skylight-cli and leaves transient files alone', async (t) => {
  const root = await workspace(t);
  const oldFile = join(root, 'dsh-serial-log', 'launcher.json');
  const newFile = join(root, 'skylight-cli', 'launcher.json');
  const transient = join(root, 'dsh-serial-log', 'cli-123-abcd1234.json');
  await mkdir(join(root, 'dsh-serial-log'), { recursive: true });
  await writeFile(oldFile, '{"mode":"host"}');
  await writeFile(transient, '{"pid":123}');

  const warnings = [];
  const result = await migrateLauncherPrefs({ oldFile, newFile, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'moved');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(newFile, 'utf8'), '{"mode":"host"}');
  assert.equal(existsSync(oldFile), false, '同盘 rename 后旧文件不再存在');
  assert.equal(existsSync(transient), true, '旧目录里的临时接头文件不迁移也不删除');

  // 幂等：再跑一次，新位置已存在 → 跳过，不覆盖。
  const again = await migrateLauncherPrefs({ oldFile, newFile });
  assert.equal(again.status, 'skipped-new-exists');
  assert.equal(await readFile(newFile, 'utf8'), '{"mode":"host"}');
});

test('launcher migration: skips when new launcher.json already exists without overwriting', async (t) => {
  const root = await workspace(t);
  const oldFile = join(root, 'dsh-serial-log', 'launcher.json');
  const newFile = join(root, 'skylight-cli', 'launcher.json');
  await mkdir(join(root, 'dsh-serial-log'), { recursive: true });
  await mkdir(join(root, 'skylight-cli'), { recursive: true });
  await writeFile(oldFile, '{"mode":"old"}');
  await writeFile(newFile, '{"mode":"new"}');

  const result = await migrateLauncherPrefs({ oldFile, newFile });
  assert.equal(result.status, 'skipped-new-exists');
  assert.equal(await readFile(newFile, 'utf8'), '{"mode":"new"}', '新位置不被覆盖');
  assert.equal(await readFile(oldFile, 'utf8'), '{"mode":"old"}', '旧文件保留');
});

test('launcher migration: skips when old launcher.json is absent', async (t) => {
  const root = await workspace(t);
  const oldFile = join(root, 'dsh-serial-log', 'launcher.json');
  const newFile = join(root, 'skylight-cli', 'launcher.json');
  const result = await migrateLauncherPrefs({ oldFile, newFile });
  assert.equal(result.status, 'absent');
  assert.deepEqual(result.warnings, []);
  assert.equal(existsSync(newFile), false);
});

test('launcher migration: rename failure degrades to copy, keeps old file, warns only', async (t) => {
  const root = await workspace(t);
  const oldFile = join(root, 'dsh-serial-log', 'launcher.json');
  const newFile = join(root, 'skylight-cli', 'launcher.json');
  await mkdir(join(root, 'dsh-serial-log'), { recursive: true });
  await writeFile(oldFile, '{"mode":"host"}');

  const warnings = [];
  const result = await migrateLauncherPrefs({
    oldFile,
    newFile,
    rename: async () => {
      const error = new Error('cross-device link not permitted');
      error.code = 'EXDEV';
      throw error;
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'copied');
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(warnings, result.warnings);
  assert.match(warnings[0], /EXDEV/);
  assert.equal(await readFile(newFile, 'utf8'), '{"mode":"host"}');
  assert.equal(await readFile(oldFile, 'utf8'), '{"mode":"host"}', '降级复制时不删旧文件');

  // 第二次运行：新文件已存在 → 跳过，不再重复告警。
  const secondWarnings = [];
  const second = await migrateLauncherPrefs({
    oldFile,
    newFile,
    rename: async () => { throw new Error('should not be called'); },
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.status, 'skipped-new-exists');
  assert.deepEqual(secondWarnings, []);
});

test('launcher migration: copy failure returns failed with warning and never throws', async (t) => {
  const root = await workspace(t);
  const oldFile = join(root, 'dsh-serial-log', 'launcher.json');
  const newFile = join(root, 'skylight-cli', 'launcher.json');
  await mkdir(join(root, 'dsh-serial-log'), { recursive: true });
  await writeFile(oldFile, '{"mode":"host"}');

  const warnings = [];
  const result = await migrateLauncherPrefs({
    oldFile,
    newFile,
    rename: async () => {
      const error = new Error('rename denied');
      error.code = 'EACCES';
      throw error;
    },
    copyFile: async () => {
      const error = new Error('copy denied');
      error.code = 'EACCES';
      throw error;
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.warnings.length, 1);
  assert.match(warnings[0], /EACCES/);
  assert.equal(existsSync(newFile), false);
  assert.equal(await readFile(oldFile, 'utf8'), '{"mode":"host"}', '失败时旧文件原样保留');
});

// ---------------------------------------------------------------- Electron userData 迁移

test('userData migration: moves legacy dsh-pane directory to Skylight', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(join(legacy, 'Local Storage'), { recursive: true });
  await writeFile(join(legacy, 'Local Storage', 'leveldb.txt'), 'session-history');

  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'moved');
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(current, 'Local Storage', 'leveldb.txt'), 'utf8'), 'session-history');
  assert.equal(existsSync(legacy), false);

  // 幂等：新目录已存在 → 跳过。
  const again = await migrateUserDataDirectory({ appData });
  assert.equal(again.status, 'skipped-new-exists');
  assert.equal(await readFile(join(current, 'Local Storage', 'leveldb.txt'), 'utf8'), 'session-history');
});

test('userData migration: skips when new directory already exists', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await mkdir(current, { recursive: true });
  await writeFile(join(legacy, 'old.txt'), 'old');
  await writeFile(join(current, 'new.txt'), 'new');

  const result = await migrateUserDataDirectory({ appData });
  assert.equal(result.status, 'skipped-new-exists');
  assert.equal(await readFile(join(current, 'new.txt'), 'utf8'), 'new');
  assert.equal(await readFile(join(legacy, 'old.txt'), 'utf8'), 'old', '旧目录保留');
});

test('userData migration: skips when legacy directory is absent', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const result = await migrateUserDataDirectory({ appData });
  assert.equal(result.status, 'absent');
  assert.equal(existsSync(join(appData, PRODUCT_NAME)), false);
});

test('userData migration: rename failure warns and continues without throwing', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'state.txt'), 'keep');

  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      rename: async () => {
        const error = new Error('directory busy');
        error.code = 'EBUSY';
        throw error;
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(warnings, result.warnings);
  assert.match(warnings[0], /EBUSY/);
  assert.equal(await readFile(join(legacy, 'state.txt'), 'utf8'), 'keep', '旧目录原样保留');
  assert.equal(existsSync(join(appData, PRODUCT_NAME)), false);

  // warn 自己抛错也不能把启动拖死。
  const stillSafe = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      rename: async () => {
        const error = new Error('directory busy');
        error.code = 'EBUSY';
        throw error;
      },
    },
    warn: () => { throw new Error('logger down'); },
  });
  assert.equal(stillSafe.status, 'failed');
});

test('userData migration: invalid appData is skipped with a warning', async () => {
  const warnings = [];
  const result = await migrateUserDataDirectory({ appData: '  ', warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'skipped-invalid');
  assert.equal(warnings.length, 1);
});

test('userData migration: empty pre-created Skylight shell is replaced by legacy data', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(join(legacy, 'Local Storage'), { recursive: true });
  await writeFile(join(legacy, 'Local Storage', 'leveldb.txt'), 'session-history');
  await mkdir(current, { recursive: true });

  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'moved');
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(current, 'Local Storage', 'leveldb.txt'), 'utf8'), 'session-history');
  assert.equal(existsSync(legacy), false);
  assert.deepEqual((await readdir(appData)).filter((name) => name !== PRODUCT_NAME), [], '空壳备份清理干净');
});

test('userData migration: pure-cache pre-created shell is replaced by legacy data', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(join(current, 'GPUPersistentCache'), { recursive: true });
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');
  await writeFile(join(current, 'Local State'), '{}');
  await mkdir(join(legacy, 'Local Storage', 'leveldb'), { recursive: true });
  await writeFile(join(legacy, 'Local Storage', 'leveldb', '000005.ldb'), 'old-data');
  await writeFile(join(legacy, 'Preferences'), '{"theme":"dark"}');

  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'moved');
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), '{"theme":"dark"}');
  assert.equal(await readFile(join(current, 'Local Storage', 'leveldb', '000005.ldb'), 'utf8'), 'old-data');
  assert.equal(existsSync(join(current, 'GPUPersistentCache')), false, '空壳缓存随备份一起清掉');
  assert.equal(existsSync(legacy), false);
  assert.deepEqual((await readdir(appData)).filter((name) => name !== PRODUCT_NAME), []);
});

test('userData migration: real new user data is never overwritten and skip is recorded', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(join(legacy, 'Local Storage', 'leveldb'), { recursive: true });
  await writeFile(join(legacy, 'Local Storage', 'leveldb', '000005.ldb'), 'old-data');
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'Local Storage', 'leveldb'), { recursive: true });
  await writeFile(join(current, 'Local Storage', 'leveldb', '000003.log'), 'new-data');
  await writeFile(join(current, 'Preferences'), 'new-prefs');

  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'skipped-new-exists');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /已存在且含用户数据/);
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'new-prefs');
  assert.equal(await readFile(join(current, 'Local Storage', 'leveldb', '000003.log'), 'utf8'), 'new-data');
  assert.equal(await readFile(join(legacy, 'Preferences'), 'utf8'), 'old-prefs');
  assert.equal(await readFile(join(legacy, 'Local Storage', 'leveldb', '000005.ldb'), 'utf8'), 'old-data');
});

test('userData migration: mixed cache and user data target is skipped as a whole', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'GPUPersistentCache'), { recursive: true });
  await writeFile(join(current, 'GPUPersistentCache', 'data_0'), 'cache');
  await mkdir(join(current, 'Local Storage', 'leveldb'), { recursive: true });
  await writeFile(join(current, 'Local Storage', 'leveldb', '000003.log'), 'new-data');

  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'skipped-new-exists');
  assert.equal(warnings.length, 1);
  assert.equal(await readFile(join(current, 'GPUPersistentCache', 'data_0'), 'utf8'), 'cache');
  assert.equal(await readFile(join(current, 'Local Storage', 'leveldb', '000003.log'), 'utf8'), 'new-data');
  assert.equal(await readFile(join(legacy, 'Preferences'), 'utf8'), 'old-prefs');
  assert.deepEqual((await readdir(appData)).sort(), ['Skylight', 'dsh-pane'], '不做任何部分搬迁');
});

test('userData migration: target lock/unknown file or non-directory is skipped conservatively', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(current, { recursive: true });
  await writeFile(join(current, 'LOCK'), 'locked');

  const lockWarnings = [];
  const locked = await migrateUserDataDirectory({ appData, warn: (message) => lockWarnings.push(message) });
  assert.equal(locked.status, 'skipped-new-exists');
  assert.equal(lockWarnings.length, 1);
  assert.equal(await readFile(join(current, 'LOCK'), 'utf8'), 'locked');
  assert.equal(await readFile(join(legacy, 'Preferences'), 'utf8'), 'old-prefs');

  const fileAppData = await workspace(t, 'skylight-userdata-');
  await mkdir(join(fileAppData, 'dsh-pane'), { recursive: true });
  await writeFile(join(fileAppData, 'dsh-pane', 'Preferences'), 'old-prefs');
  await writeFile(join(fileAppData, PRODUCT_NAME), 'not-a-directory');
  const fileWarnings = [];
  const asFile = await migrateUserDataDirectory({ appData: fileAppData, warn: (message) => fileWarnings.push(message) });
  assert.equal(asFile.status, 'skipped-new-exists');
  assert.equal(fileWarnings.length, 1);
  assert.equal(await readFile(join(fileAppData, PRODUCT_NAME), 'utf8'), 'not-a-directory');
  assert.equal(await readFile(join(fileAppData, 'dsh-pane', 'Preferences'), 'utf8'), 'old-prefs');
});

test('userData migration: target appearing as empty shell during rename is taken over without warning', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');

  let renameCalls = 0;
  const fs = {
    stat,
    readdir,
    rm,
    rename: async (from, to) => {
      renameCalls += 1;
      if (renameCalls === 1) {
        // 模拟 Electron 在检查之后、rename 之前抢建目标空目录，让第一次 rename 撞 EPERM。
        await mkdir(to, { recursive: true });
        const error = new Error('operation not permitted');
        error.code = 'EPERM';
        throw error;
      }
      return rename(from, to);
    },
  };
  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, fs, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'moved');
  assert.deepEqual(warnings, [], 'EPERM 后成功接管空壳，不应留下失败告警');
  assert.equal(renameCalls, 3);
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'old-prefs');
  assert.equal(existsSync(legacy), false);
  assert.deepEqual((await readdir(appData)).filter((name) => name !== PRODUCT_NAME), []);
});

test('userData migration: target appearing with real data during rename is skipped and preserved', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');

  let renameCalls = 0;
  const fs = {
    stat,
    readdir,
    rm,
    rename: async (from, to) => {
      renameCalls += 1;
      if (renameCalls === 1) {
        await mkdir(to, { recursive: true });
        await writeFile(join(to, 'Preferences'), 'new-prefs');
        const error = new Error('operation not permitted');
        error.code = 'EPERM';
        throw error;
      }
      return rename(from, to);
    },
  };
  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, fs, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'skipped-new-exists');
  assert.equal(renameCalls, 1, '真实新数据不尝试挪动/覆盖');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /已存在且含用户数据/);
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'new-prefs');
  assert.equal(await readFile(join(legacy, 'Preferences'), 'utf8'), 'old-prefs');
});

test('userData migration: shell swap failure restores shell and preserves legacy', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');

  let renameCalls = 0;
  const fs = {
    stat,
    readdir,
    rm,
    rename: async (from, to) => {
      renameCalls += 1;
      if (renameCalls === 2) {
        const error = new Error('access denied');
        error.code = 'EACCES';
        throw error;
      }
      return rename(from, to);
    },
  };
  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, fs, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'failed');
  assert.equal(renameCalls, 3);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EACCES/);
  assert.equal(await readFile(join(current, 'ShaderCache', 'index'), 'utf8'), 'cache', '空壳恢复回目标');
  assert.equal(await readFile(join(legacy, 'Preferences'), 'utf8'), 'old-prefs', '旧目录原样保留');
  assert.deepEqual(
    (await readdir(appData)).filter((name) => name !== PRODUCT_NAME && name !== 'dsh-pane'),
    [],
    '备份目录恢复后不残留',
  );
});

test('userData migration: shell backup rename failure warns and preserves both directories', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(current, { recursive: true });
  await writeFile(join(current, 'ShaderCache'), 'cache');

  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir,
      rm,
      rename: async () => {
        const error = new Error('directory busy');
        error.code = 'EPERM';
        throw error;
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'failed');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EPERM/);
  assert.equal(await readFile(join(current, 'ShaderCache'), 'utf8'), 'cache');
  assert.equal(await readFile(join(legacy, 'Preferences'), 'utf8'), 'old-prefs');
});

test('userData migration: Electron-locked shell target is merged with legacy data without warning', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(join(legacy, 'Local Storage', 'leveldb'), { recursive: true });
  await writeFile(join(legacy, 'Local Storage', 'leveldb', '000005.ldb'), 'old-data');
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'GPUPersistentCache', 'DawnGraphiteCache'), { recursive: true });
  await writeFile(join(current, 'GPUPersistentCache', 'DawnGraphiteCache', 'entry'), 'cache');
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');
  await writeFile(join(current, 'Local State'), '{}');

  let blockedDirRename = 0;
  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir,
      rm,
      rename: async (from, to) => {
        if (from === current) {
          // 模拟 Electron 正打开目标缓存：整个目录 rename 一直 EPERM。
          blockedDirRename += 1;
          const error = new Error('operation not permitted');
          error.code = 'EPERM';
          throw error;
        }
        return rename(from, to);
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'moved');
  assert.deepEqual(warnings, []);
  assert.equal(blockedDirRename, 8, '整目录换名先按瞬时 EPERM 重试，仍被占用则合并真实数据');
  assert.equal(await readFile(join(current, 'Local Storage', 'leveldb', '000005.ldb'), 'utf8'), 'old-data');
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'old-prefs');
  // 目标里 Electron 刚生成的缓存保留（合并迁移不动它们）。
  assert.equal(await readFile(join(current, 'GPUPersistentCache', 'DawnGraphiteCache', 'entry'), 'utf8'), 'cache');
  assert.equal(await readFile(join(current, 'ShaderCache', 'index'), 'utf8'), 'cache');
  assert.equal(existsSync(legacy), false, '旧目录只剩缓存/已空，整目录清掉');
  assert.deepEqual((await readdir(appData)).filter((name) => name !== PRODUCT_NAME), []);
});

test('userData migration: locked shell merge failure restores moved entries and preserves legacy', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(join(legacy, 'Local Storage', 'leveldb'), { recursive: true });
  await writeFile(join(legacy, 'Local Storage', 'leveldb', '000005.ldb'), 'old-data');
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'GPUPersistentCache'), { recursive: true });
  await writeFile(join(current, 'GPUPersistentCache', 'entry'), 'cache');

  let childRenames = 0;
  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir,
      rm,
      rename: async (from, to) => {
        if (from === current) {
          const error = new Error('operation not permitted');
          error.code = 'EPERM';
          throw error;
        }
        if (from.startsWith(`${legacy}${sep}`)) {
          childRenames += 1;
          if (childRenames === 2) {
            const error = new Error('access denied');
            error.code = 'EACCES';
            throw error;
          }
        }
        return rename(from, to);
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'failed');
  assert.equal(childRenames, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EACCES/);
  assert.deepEqual(await readdir(current), ['GPUPersistentCache'], '已搬条目不残留在新目录');
  assert.equal(await readFile(join(current, 'GPUPersistentCache', 'entry'), 'utf8'), 'cache', '目标空壳保持原样');
  assert.equal(await readFile(join(legacy, 'Preferences'), 'utf8'), 'old-prefs', '已搬条目回滚，旧目录完整');
  assert.equal(await readFile(join(legacy, 'Local Storage', 'leveldb', '000005.ldb'), 'utf8'), 'old-data');
  assert.deepEqual((await readdir(appData)).filter((name) => name !== PRODUCT_NAME && name !== 'dsh-pane'), []);
});

test('userData migration: locked shell cleanup failure still succeeds and next launch clears silently', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');

  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir,
      rename: async (from, to) => {
        if (from === current) {
          const error = new Error('operation not permitted');
          error.code = 'EPERM';
          throw error;
        }
        return rename(from, to);
      },
      rm: async () => {
        const error = new Error('directory busy');
        error.code = 'EPERM';
        throw error;
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'moved', '旧目录只剩空壳，删不掉也不影响迁移成功');
  assert.deepEqual(warnings, []);
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'old-prefs');
  assert.equal(existsSync(legacy), true);

  // 下次启动：新目录是真实数据，旧目录只剩空壳 → 静默清掉，不重复告警。
  const secondWarnings = [];
  const second = await migrateUserDataDirectory({
    appData,
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.status, 'skipped-new-exists');
  assert.deepEqual(secondWarnings, []);
  assert.equal(existsSync(legacy), false);
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'old-prefs');
});

test('userData migration: target real data appearing mid-merge is never overwritten', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');

  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir,
      rm,
      rename: async (from, to) => {
        if (from === current) {
          const error = new Error('operation not permitted');
          error.code = 'EPERM';
          throw error;
        }
        if (from === join(legacy, 'Preferences')) {
          // 模拟 Electron 在合并途中抢建了同名真实数据；rename 不能覆盖它。
          await writeFile(to, 'new-prefs');
          const error = new Error('operation not permitted');
          error.code = 'EPERM';
          throw error;
        }
        return rename(from, to);
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'failed');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EPERM/);
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'new-prefs', '新数据不被覆盖');
  assert.equal(await readFile(join(legacy, 'Preferences'), 'utf8'), 'old-prefs', '旧数据保留');
  assert.equal(await readFile(join(current, 'ShaderCache', 'index'), 'utf8'), 'cache');
});

test('userData migration: an entry appearing between the pre-check and the move is a collision, not an overwrite', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await writeFile(join(legacy, 'session.txt'), 'old-session');
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');

  let destinationChecks = 0;
  let injectedName = null;
  const fs = {
    stat: async (target) => {
      if (target.startsWith(`${current}${sep}`)) {
        destinationChecks += 1;
        // 第二项搬动前的 exists 复查：Electron 抢先落了同名真实数据。
        if (destinationChecks === 2) {
          injectedName = target.slice(current.length + 1);
          await writeFile(target, 'new-data');
        }
      }
      return stat(target);
    },
    readdir,
    rm,
    rename: async (from, to) => {
      if (from === current) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return rename(from, to);
    },
  };
  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, fs, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'skipped-new-exists');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /已存在且含用户数据/);
  assert.ok(injectedName, '确实命中了逐项搬动前的复查');
  assert.equal(await readFile(join(current, injectedName), 'utf8'), 'new-data', '新数据不被覆盖');
  assert.deepEqual((await readdir(legacy)).sort(), ['Preferences', 'session.txt'], '已搬条目回滚，旧数据完整');
  assert.deepEqual((await readdir(current)).sort(), ['ShaderCache', injectedName].sort());
});

test('userData migration: a backup left by a failed restore is swept on the next start', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');

  let renameCalls = 0;
  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir,
      rm,
      rename: async (from, to) => {
        renameCalls += 1;
        if (renameCalls === 2 || renameCalls === 3) {
          // legacy→current 失败，随后恢复 backup→current 也失败：留下备份残留。
          throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        }
        return rename(from, to);
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'failed');
  assert.equal(warnings.length, 1);
  const residues = (await readdir(appData)).filter((name) => name.includes('.migration-backup-'));
  assert.equal(residues.length, 1, '恢复失败留下备份残留');
  assert.equal(await readFile(join(appData, residues[0], 'ShaderCache', 'index'), 'utf8'), 'cache');
  assert.equal(existsSync(current), false);

  // 下一次启动：先 best-effort 清掉残留，再按“目标不存在”整目录迁移。
  const secondWarnings = [];
  const second = await migrateUserDataDirectory({ appData, warn: (message) => secondWarnings.push(message) });
  assert.equal(second.status, 'moved');
  assert.deepEqual(secondWarnings, []);
  assert.deepEqual((await readdir(appData)).filter((name) => name !== PRODUCT_NAME), [], '残渣清理干净');
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'old-prefs');
});

test('userData migration: backup sweep never deletes a residue that holds real data', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  // 纯缓存残留（匹配前缀）：应被清掉。
  const cacheResidue = join(appData, `.${PRODUCT_NAME}.migration-backup-111-222-dir`);
  await mkdir(join(cacheResidue, 'ShaderCache'), { recursive: true });
  await writeFile(join(cacheResidue, 'ShaderCache', 'index'), 'cache');
  // 含真实数据的同名残留：绝不能删（评审 M6）。
  const realResidue = join(appData, `.${PRODUCT_NAME}.migration-backup-333-444-dir`);
  await mkdir(join(realResidue, 'Local Storage', 'leveldb'), { recursive: true });
  await writeFile(join(realResidue, 'Local Storage', 'leveldb', '000005.ldb'), 'REAL-RESIDUE');
  await writeFile(join(realResidue, 'Preferences'), 'residue-prefs');
  // 前缀不匹配 / pid 非数字：即使内容是缓存也不动。
  const noDot = join(appData, `${PRODUCT_NAME}.migration-backup-111-222-dir`);
  await mkdir(noDot, { recursive: true });
  await writeFile(join(noDot, 'ShaderCache'), 'cache');
  const nonNumeric = join(appData, `.${PRODUCT_NAME}.migration-backup-abc-dir`);
  await mkdir(nonNumeric, { recursive: true });
  await writeFile(join(nonNumeric, 'ShaderCache'), 'cache');

  const warnings = [];
  const result = await migrateUserDataDirectory({ appData, warn: (message) => warnings.push(message) });
  assert.equal(result.status, 'moved');
  assert.deepEqual(warnings, []);
  assert.equal(existsSync(cacheResidue), false, '纯缓存残留被清掉');
  assert.equal(
    await readFile(join(realResidue, 'Local Storage', 'leveldb', '000005.ldb'), 'utf8'),
    'REAL-RESIDUE',
    '含真实数据的同名残留不被删除',
  );
  assert.equal(await readFile(join(realResidue, 'Preferences'), 'utf8'), 'residue-prefs');
  assert.equal(await readFile(join(noDot, 'ShaderCache'), 'utf8'), 'cache', '无前导点的不动');
  assert.equal(await readFile(join(nonNumeric, 'ShaderCache'), 'utf8'), 'cache', '非数字名字不动');
  assert.equal(await readFile(join(appData, PRODUCT_NAME, 'Preferences'), 'utf8'), 'old-prefs', '迁移本身正常完成');
});

test('userData migration: backup sweep failures never block the migration', async (t) => {
  // ① 清扫 rm 失败：只留残渣，不阻断本次迁移。
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  const residue = join(appData, `.${PRODUCT_NAME}.migration-backup-555-666-dir`);
  await mkdir(join(residue, 'ShaderCache'), { recursive: true });
  await writeFile(join(residue, 'ShaderCache', 'index'), 'cache');
  let residueRmCalls = 0;
  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir,
      rename,
      rm: async (target, options) => {
        if (target === residue) {
          residueRmCalls += 1;
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
        return rm(target, options);
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'moved');
  assert.deepEqual(warnings, []);
  assert.equal(residueRmCalls, 1, '清扫确实尝试过并失败');
  assert.equal(existsSync(residue), true, '清扫失败留下残渣');
  assert.equal(await readFile(join(appData, PRODUCT_NAME, 'Preferences'), 'utf8'), 'old-prefs');

  // ② 列 appData 失败：清扫直接跳过，不阻断本次迁移。
  const appData2 = await workspace(t, 'skylight-userdata-');
  await mkdir(join(appData2, 'dsh-pane'), { recursive: true });
  await writeFile(join(appData2, 'dsh-pane', 'Preferences'), 'old-prefs-2');
  const secondWarnings = [];
  const second = await migrateUserDataDirectory({
    appData: appData2,
    fs: {
      stat,
      rename,
      rm,
      readdir: async (target) => {
        if (target === appData2) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        return readdir(target);
      },
    },
    warn: (message) => secondWarnings.push(message),
  });
  assert.equal(second.status, 'moved');
  assert.deepEqual(secondWarnings, []);
  assert.equal(await readFile(join(appData2, PRODUCT_NAME, 'Preferences'), 'utf8'), 'old-prefs-2');
});

test('userData migration: a new entry appearing in the legacy dir before delete aborts cleanup', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');

  let legacyListings = 0;
  let legacyRmCalls = 0;
  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir: async (target) => {
        if (target === legacy) {
          legacyListings += 1;
          // 合并开始时清单只有 Preferences；删旧目录前的复查看到白名单外的新条目。
          if (legacyListings >= 2) return ['Preferences', 'late-write.json'];
          return ['Preferences'];
        }
        return readdir(target);
      },
      rm: async (target, options) => {
        if (target === legacy) {
          legacyRmCalls += 1;
          return;
        }
        return rm(target, options);
      },
      rename: async (from, to) => {
        if (from === current) {
          throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        }
        return rename(from, to);
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'moved');
  assert.deepEqual(warnings, []);
  assert.equal(legacyRmCalls, 0, '发现白名单外新条目后放弃删除');
  assert.equal(existsSync(legacy), true, '旧目录保留残渣');
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'old-prefs');
});

test('userData migration: legacy shell cleanup re-checks entries before deleting', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'ShaderCache'), 'cache');
  await mkdir(join(current, 'Local Storage'), { recursive: true });
  await writeFile(join(current, 'Preferences'), 'new-prefs');

  let legacyListings = 0;
  let legacyRmCalls = 0;
  const warnings = [];
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir: async (target) => {
        if (target === legacy) {
          legacyListings += 1;
          if (legacyListings >= 2) return ['ShaderCache', 'Preferences'];
          return ['ShaderCache'];
        }
        return readdir(target);
      },
      // 只记数并继续真正删除；断言放在调用返回之后，避免 AssertionError 被生产 try/catch
      // 吞成“删除失败”，让删前复查被删掉时用例仍绿（评审 B3）。
      rm: async (target, options) => {
        if (target === legacy) legacyRmCalls += 1;
        return rm(target, options);
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'skipped-new-exists');
  assert.equal(warnings.length, 1, '目标真实数据保留，旧目录残渣保留');
  assert.equal(legacyRmCalls, 0, '删前复查发现白名单外条目后不得调用 rm');
  assert.equal(existsSync(legacy), true);
  assert.equal(await readFile(join(legacy, 'ShaderCache'), 'utf8'), 'cache');
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'new-prefs');
});

test('userData migration: ENOTEMPTY is a definite conflict, not retried as transient', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'Preferences'), 'old-prefs');
  await mkdir(join(current, 'ShaderCache'), { recursive: true });
  await writeFile(join(current, 'ShaderCache', 'index'), 'cache');

  let dirRenameCalls = 0;
  const warnings = [];
  const started = Date.now();
  const result = await migrateUserDataDirectory({
    appData,
    fs: {
      stat,
      readdir,
      rm,
      rename: async (from, to) => {
        if (from === current) {
          dirRenameCalls += 1;
          throw Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' });
        }
        return rename(from, to);
      },
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(result.status, 'moved', 'ENOTEMPTY 后直接走合并回退');
  assert.deepEqual(warnings, []);
  assert.equal(dirRenameCalls, 1, 'ENOTEMPTY 不按瞬时错误重试');
  assert.ok(Date.now() - started < 500, '省掉 8 次 × 20ms 的无谓重试');
  assert.equal(await readFile(join(current, 'Preferences'), 'utf8'), 'old-prefs');
});

test('electron call site: setName → userData migration → whenReady, failure only warns', async (t) => {
  const appData = await workspace(t, 'skylight-userdata-');
  const legacy = join(appData, 'dsh-pane');
  const current = join(appData, PRODUCT_NAME);
  await mkdir(join(legacy, 'Local Storage'), { recursive: true });
  await writeFile(join(legacy, 'Local Storage', 'leveldb.txt'), 'old-data');

  const events = [];
  const warnings = [];
  let movedBeforeReady = false;
  const fakeApp = {
    isPackaged: false,
    setName(name) { events.push(`setName:${name}`); },
    getPath(name) {
      events.push(`getPath:${name}`);
      return name === 'appData' ? appData : null;
    },
    async whenReady() {
      movedBeforeReady = existsSync(join(current, 'Local Storage', 'leveldb.txt')) && !existsSync(legacy);
      events.push('whenReady');
    },
    on() {},
    requestSingleInstanceLock() {},
    setAppUserModelId() {},
  };
  const fakeElectron = {
    app: fakeApp,
    BrowserWindow: class {},
    ipcMain: { handle() {}, on() {} },
  };
  const shell = await createElectronShell({
    electron: fakeElectron,
    argv: ['electron', 'shell/main.mjs', '--shell=never'],
    launchHost: async () => ({ ok: true, mode: 'attach', pid: 1, url: 'http://127.0.0.1:1', token: 't' }),
    spawnShell: async () => { throw new Error('--shell=never 不应起窗'); },
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(events, ['setName:Skylight', 'getPath:appData', 'whenReady']);
  assert.equal(movedBeforeReady, true, '迁移必须在 whenReady 之前完成');
  assert.deepEqual(warnings, []);
  assert.equal(shell.shellMode, 'never');

  const failEvents = [];
  const failWarnings = [];
  const failingApp = {
    isPackaged: false,
    setName(name) { failEvents.push(`setName:${name}`); },
    getPath(name) {
      failEvents.push(`getPath:${name}`);
      const error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    },
    async whenReady() { failEvents.push('whenReady'); },
    on() {},
    requestSingleInstanceLock() {},
    setAppUserModelId() {},
  };
  await createElectronShell({
    electron: { app: failingApp, BrowserWindow: class {}, ipcMain: { handle() {}, on() {} } },
    argv: ['electron', 'shell/main.mjs', '--shell=never'],
    launchHost: async () => ({ ok: true, mode: 'attach', pid: 1, url: 'http://127.0.0.1:1', token: 't' }),
    spawnShell: async () => { throw new Error('--shell=never 不应起窗'); },
    warn: (message) => failWarnings.push(message),
  });
  assert.deepEqual(failEvents, ['setName:Skylight', 'getPath:appData', 'whenReady']);
  assert.equal(failWarnings.length, 1);
  assert.match(failWarnings[0], /EPERM/);
});

test('main host call site: launcherMigration runs once after migrate and before acquire with { env, warn }', async (t) => {
  const root = await workspace(t, 'skylight-host-order-');
  const order = [];
  const env = { SKYLIGHT_HOME: root };
  const warnings = [];
  const warn = (message) => warnings.push(message);
  const launcherCalls = [];
  const host = await createMainHost({
    directory: root,
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
    env,
    shellMode: 'never',
    services: null,
    migrate: async () => { order.push('migrate'); return { warnings: [] }; },
    launcherMigration: async (arg) => { order.push('launcher'); launcherCalls.push(arg); },
    acquire: async () => {
      order.push('acquire');
      return { ok: false, error: { code: 'host/start-failed', message: 'stop after acquire' } };
    },
    warn,
  });
  assert.deepEqual(order, ['migrate', 'launcher', 'acquire']);
  assert.equal(launcherCalls.length, 1);
  assert.equal(launcherCalls[0].env, env);
  assert.equal(launcherCalls[0].warn, warn);
  assert.equal(host.state, 'error');
  assert.deepEqual(warnings, []);
});

test('main host call site: launcherMigration failure only warns and still acquires', async (t) => {
  const root = await workspace(t, 'skylight-host-order-');
  const order = [];
  const warnings = [];
  const host = await createMainHost({
    directory: root,
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
    shellMode: 'never',
    services: null,
    migrate: async () => { order.push('migrate'); return { warnings: [] }; },
    launcherMigration: async () => {
      order.push('launcher');
      const error = new Error('access denied');
      error.code = 'EACCES';
      throw error;
    },
    acquire: async () => {
      order.push('acquire');
      return { ok: false, error: { code: 'host/start-failed', message: 'stop after acquire' } };
    },
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(order, ['migrate', 'launcher', 'acquire']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EACCES/);
  assert.equal(host.state, 'error');
});
