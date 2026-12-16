import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { PRODUCT_NAME, migrateUserDataDirectory } from '../shell/main.mjs';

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
