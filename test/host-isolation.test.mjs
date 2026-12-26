// 第五批收口：`--instance` 的隔离护栏（评审①）与启动期迁移不越过隔离根（评审②）。
//
// 三条防线各有测试：
// - 纯函数 `instanceIsolationRefusal`：默认存储根 + 实例 → 拒绝；显式根 → 放行；
// - `createMainHost`：拒绝发生在任何迁移/拿锁/建目录之前；隔离实例跳过用户目录迁移；
// - 真实入口子进程：单独 `--instance` 退出 1、默认根一个文件都不写；隔离实例启动后
//   `%LOCALAPPDATA%`/家目录保持逐字节不变（launcher 偏好迁移不跑）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMainHost, instanceIsolationRefusal } from '../app/main.mjs';
import { resolveHostDirectory } from '../app/announce.mjs';
import {
  migrateLauncherPrefs,
  resolveLauncherPrefsFile,
  resolveLegacyLauncherPrefsFile,
} from '../app/migrate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN = path.join(ROOT, 'app', 'main.mjs');

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function workspace(t, label) {
  const dir = await mkdtemp(path.join(tmpdir(), `host-iso-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * 入口子进程的隔离 env：把 `HOME`/`USERPROFILE`/平台状态目录都指到临时目录，
 * 并清掉可能从开发机继承的 SKYLIGHT_HOME。默认存储根因此落在临时目录里，
 * 测试失败也不会碰到真实用户数据。
 */
function entryEnv(home, { skylightHome = null, temp = null } = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: temp ?? home,
    TEMP: temp ?? home,
    TMP: temp ?? home,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
  delete env.SKYLIGHT_HOME;
  delete env.IO_WORKBENCH_HOME;
  if (process.platform === 'win32') env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  else env.XDG_STATE_HOME = path.join(home, '.local', 'state');
  if (skylightHome !== null) env.SKYLIGHT_HOME = skylightHome;
  return env;
}

function startEntry(env, args) {
  const child = spawn(process.execPath, [MAIN, ...args], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  return { child, tail: () => stderr };
}

function waitExit(child, timeoutMs = 20_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`子进程 ${timeoutMs}ms 内没有退出`)), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function waitFor(check, { label, timeoutMs = 20_000, intervalMs = 50, tail = () => '' }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = null;
    try {
      value = await check();
    } catch {
      value = null;
    }
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`${label} 超时（${timeoutMs}ms）${tail() === '' ? '' : `\n子进程 stderr 尾部：\n${tail()}`}`);
    }
    await sleep(intervalMs);
  }
}

/** 隔离根里的 `skylight/host-<pid>-<token8>.json`；半截文件按“还没有”处理。 */
async function waitForDiscovery(skylightHome, tail) {
  const directory = path.join(skylightHome, 'skylight');
  return waitFor(async () => {
    let names;
    try {
      names = await readdir(directory);
    } catch {
      return null;
    }
    const name = names.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
    if (name === undefined) return null;
    const file = path.join(directory, name);
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      return typeof parsed.url === 'string' ? file : null;
    } catch {
      return null;
    }
  }, { label: '隔离 Host 写出 discovery', tail });
}

async function postRpc(discovery, action, params = {}) {
  const response = await fetch(`${discovery.url}/rpc`, {
    method: 'POST',
    headers: { 'x-skylight-token': discovery.token, 'content-type': 'application/json' },
    body: JSON.stringify({ action, params, client: { kind: 'shell' } }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true, `${action} 失败：${JSON.stringify(body)}`);
  return body.value;
}

/** 目录逐文件 SHA256：用于证明隔离实例没有改写隔离外的任何东西。 */
async function snapshotTree(root) {
  const rows = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        const sha = createHash('sha256').update(await readFile(full)).digest('hex');
        rows.push(`${path.relative(root, full).split(path.sep).join('/')} ${sha}`);
      }
    }
  }
  await walk(root);
  return rows.sort();
}

test('instanceIsolationRefusal: 单独 --instance 落在默认根时拒绝，显式根放行', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', HOME: '/home/u' };
  const home = 'C:\\Users\\u';
  const platform = 'win32';

  const refused = instanceIsolationRefusal({ instance: 'p4', env, platform, home });
  assert.match(refused, /SKYLIGHT_HOME/);
  assert.match(refused, /host\.lock|lock\/discovery/);

  // SKYLIGHT_HOME 指回平台默认根（%LOCALAPPDATA%）仍不算隔离。
  assert.match(
    instanceIsolationRefusal({
      instance: 'p4',
      env: { ...env, SKYLIGHT_HOME: 'C:\\Users\\u\\AppData\\Local' },
      platform,
      home,
    }),
    /SKYLIGHT_HOME/,
  );
  // 大小写与斜杠不同但仍是同一个默认根：同样拒绝。
  assert.match(
    instanceIsolationRefusal({ instance: 'p4', directory: 'c:/users/u/appdata/local/skylight', env, platform, home }),
    /SKYLIGHT_HOME/,
  );
  // 独立存储根 / 显式别的目录：放行。
  assert.equal(
    instanceIsolationRefusal({
      instance: 'p4',
      env: { ...env, SKYLIGHT_HOME: 'D:\\iso' },
      platform,
      home,
    }),
    null,
  );
  assert.equal(instanceIsolationRefusal({ instance: 'p4', directory: 'D:\\tmp\\host', env, platform, home }), null);
  // 没有实例时永远放行：默认行为不变。
  assert.equal(instanceIsolationRefusal({ instance: '', env, platform, home }), null);

  // POSIX 口径同理。
  assert.match(
    instanceIsolationRefusal({ instance: 'p4', env: { HOME: '/home/u' }, platform: 'linux', home: '/home/u' }),
    /SKYLIGHT_HOME/,
  );
  assert.equal(
    instanceIsolationRefusal({
      instance: 'p4',
      env: { HOME: '/home/u', SKYLIGHT_HOME: '/tmp/iso' },
      platform: 'linux',
      home: '/home/u',
    }),
    null,
  );
});

test('createMainHost: 单独 --instance 在默认存储根拒绝，且不跑迁移/拿锁/写目录', async (t) => {
  const home = await workspace(t, 'refuse');
  const calls = [];
  await assert.rejects(
    createMainHost({
      env: {},
      home,
      platform: process.platform,
      instance: 'p4',
      services: null,
      migrate: async () => { calls.push('migrate'); return { warnings: [] }; },
      storageMigration: async () => { calls.push('storage'); },
      launcherMigration: async () => { calls.push('launcher'); },
      acquire: async () => { calls.push('acquire'); return { ok: true, mode: 'spawn' }; },
    }),
    (error) => {
      assert.equal(error.code, 'EINSTANCE_ISOLATION');
      assert.match(error.message, /SKYLIGHT_HOME/);
      return true;
    },
  );
  assert.deepEqual(calls, [], '拒绝必须发生在迁移/拿锁之前');
  const defaultRoot = resolveHostDirectory({ env: {}, platform: process.platform, home });
  assert.equal(existsSync(defaultRoot), false, `默认存储根不应被创建：${defaultRoot}`);
});

test('createMainHost: 隔离实例照常拿锁，但跳过存储根/launcher 迁移', async (t) => {
  const root = await workspace(t, 'allow');
  const calls = [];
  const warnings = [];
  const host = await createMainHost({
    directory: path.join(root, 'skylight'),
    dataDir: path.join(root, 'ssh'),
    logsDir: path.join(root, 'logs'),
    env: { SKYLIGHT_HOME: root },
    home: root,
    platform: process.platform,
    instance: 'p4',
    services: null,
    migrate: async () => { calls.push('migrate'); return { warnings: [] }; },
    storageMigration: async () => { calls.push('storage'); },
    launcherMigration: async () => { calls.push('launcher'); },
    acquire: async () => {
      calls.push('acquire');
      return { ok: false, error: { code: 'host/start-failed', message: 'stop after acquire' } };
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(host.state, 'error');
  assert.deepEqual(calls, ['migrate', 'acquire']);
  assert.match(host.paths.pipe, /\.p4$/);
  assert.equal(host.paths.lockFile, path.join(root, 'skylight', 'host.lock.json'));
  assert.match(warnings.join('\n'), /隔离实例（--instance）：跳过存储根与启动器偏好迁移/);
});

test('入口: 单独 --instance 退出 1，默认存储根一个文件都不写', async (t) => {
  const home = await workspace(t, 'entry-refuse');
  const env = entryEnv(home);
  const { child, tail } = startEntry(env, ['--shell=never', '--instance=standalone']);
  const result = await waitExit(child);
  assert.equal(result.code, 1, tail());
  assert.match(tail(), /--instance/);
  assert.match(tail(), /SKYLIGHT_HOME/);

  const defaultRoot = resolveHostDirectory({ env, platform: process.platform, home });
  assert.equal(existsSync(defaultRoot), false, `默认存储根不应被创建：${defaultRoot}`);
  // 整个临时 HOME 也没有多出任何文件（管道/锁/发现文件都没写）。
  assert.deepEqual(await snapshotTree(home), []);
});

test('触发路径: 不隔离时 launcher 偏好迁移确实写隔离外的默认位置', async (t) => {
  const home = await workspace(t, 'trigger');
  const env = entryEnv(home);
  const legacy = resolveLegacyLauncherPrefsFile({ env, platform: process.platform, home });
  const target = resolveLauncherPrefsFile({ env, platform: process.platform, home });
  await mkdir(path.dirname(legacy), { recursive: true });
  await writeFile(legacy, JSON.stringify({ askBeforeLaunch: false }));

  const result = await migrateLauncherPrefs({ env, platform: process.platform, home });
  assert.equal(result.status, 'moved');
  assert.equal(existsSync(legacy), false);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { askBeforeLaunch: false });
});

test('隔离实例: 启动不迁移 launcher 偏好，隔离外目录逐字节不变', async (t) => {
  const base = await workspace(t, 'launcher-iso');
  const isoHome = path.join(base, 'iso-home');
  const userHome = path.join(base, 'user-home');
  const tempDir = path.join(base, 'tmp');
  await mkdir(isoHome, { recursive: true });
  await mkdir(userHome, { recursive: true });
  await mkdir(tempDir, { recursive: true });
  const env = entryEnv(userHome, { skylightHome: isoHome, temp: tempDir });

  const legacy = resolveLegacyLauncherPrefsFile({ env, platform: process.platform, home: userHome });
  const outsideTarget = resolveLauncherPrefsFile({ env, platform: process.platform, home: userHome });
  const legacyText = JSON.stringify({ app: 'desktop', askBeforeLaunch: false });
  await mkdir(path.dirname(legacy), { recursive: true });
  await writeFile(legacy, legacyText);
  const before = await snapshotTree(userHome);

  const { child, tail } = startEntry(env, ['--shell=never', '--instance=p5iso']);
  try {
    const discoveryFile = await waitForDiscovery(isoHome, tail);
    const discovery = JSON.parse(await readFile(discoveryFile, 'utf8'));

    // 启动完成后：隔离外的旧偏好原样保留，新位置没有被创建。
    assert.equal(await readFile(legacy, 'utf8'), legacyText);
    assert.equal(existsSync(outsideTarget), false, `隔离实例写了隔离外的 ${outsideTarget}`);

    // Host 可服务只读动作；随后正常关闭（shutdown 是测试驱动的，不是原型发的）。
    const sessions = await postRpc(discovery, 'sessions.list');
    assert.ok(Array.isArray(sessions.sessions));
    await postRpc(discovery, 'host.shutdown');
    const result = await waitExit(child);
    assert.equal(result.code, 0, tail());
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }

  assert.equal(await readFile(legacy, 'utf8'), legacyText);
  assert.equal(existsSync(outsideTarget), false);
  assert.deepEqual(await snapshotTree(userHome), before, '隔离实例改写了隔离外的用户目录');
});
