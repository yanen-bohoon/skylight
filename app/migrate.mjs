import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve as resolvePath, sep as pathSep } from 'node:path';
import {
  chmod as nodeChmod,
  copyFile as nodeCopyFile,
  cp as nodeCp,
  link as nodeLink,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  readdir as nodeReaddir,
  realpath as nodeRealpath,
  rename as nodeRename,
  rm as nodeRm,
  rmdir as nodeRmdir,
  stat as nodeStat,
  writeFile as nodeWriteFile,
} from 'node:fs/promises';
import { JsonFileDocumentStore, writeFileAtomically } from '../host/ssh-storage.js';
import { resolveStorageRoot } from '../host/storage-paths.js';
import { UNCATEGORIZED_PROJECT_KEY } from '../host/project-scope.js';

/**
 * 契约 §3.6 的三步一次性迁移：把「旧默认项目键」的落盘痕迹搬到 `uncategorized`。
 *
 * 调用点在 `app/main.mjs`（U15 接线）：锁拿稳之后、起服务之前，**同步等完**再对外
 * 提供服务——迁移没跑完就开放端口，读到的会是迁移一半的档案。
 *
 * 三条红线，全是从"启动不能被一份坏档案拖死"来的：
 *   1. 任何一步失败只告警，绝不抛给启动流程；
 *   2. 标记只在「步骤 1、2 都成功」后写，"本来就没有旧值"也算成功；
 *   3. `ssh-key-secrets.json` 永不打开——密钥按 id 存取，里面没有 projectKey。
 */

const LEGACY_PROJECT_KEY = 'io-workbench-default';

/** 项目目录名 = sha256(key) 十六进制前 16 位，与 `host/log-archive.js#projectScopeHash` 同式。 */
function scopeHash(key) {
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
}

/** 契约里写死的两个目录名，测试再自算一遍对账（`host-migration.test.mjs`）。 */
export const LEGACY_LOG_DIRECTORY = scopeHash(LEGACY_PROJECT_KEY);
export const UNCATEGORIZED_LOG_DIRECTORY = scopeHash(UNCATEGORIZED_PROJECT_KEY);
export const MIGRATION_MARKER_FILE = 'migration-uncategorized.json';
export const MIGRATION_VERSION = 1;

/** 步骤 2 要改写的四份 SSH 文档；`ssh-key-secrets.json` 不在这张表里，是有意的。 */
export const SSH_DOCUMENTS = Object.freeze([
  'ssh-profiles.json',
  'ssh-host-keys.json',
  'ssh-audit.json',
  'terminal-archives.json',
]);

async function pathKind(target, stat) {
  try {
    return (await stat(target)).isDirectory() ? 'directory' : 'other';
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing';
    // 路径存在但探不到（权限、坏链接）：按"存在"处理，宁可不动。
    return 'unknown';
  }
}

/**
 * 步骤 1：日志目录改名。
 *
 * 旧新同时存在时只告警、两边都不动——合并两份归档没有无歧义的正确答案，旧档交给
 * 保留期自然清掉。返回 `false` 表示"新旧并存被跳过"，用于提示标记虽写但冲突仍在。
 *
 * @returns {Promise<{ status: 'renamed' | 'absent' | 'conflict' | 'failed', warnings: string[] }>}
 */
export async function migrateLogDirectory({ logsDir, rename = nodeRename, stat = nodeStat } = {}) {
  const warnings = [];
  if (typeof logsDir !== 'string' || logsDir.length === 0) {
    return { status: 'failed', warnings: ['migration: 日志目录未配置，步骤 1 跳过'] };
  }
  const legacy = join(logsDir, LEGACY_LOG_DIRECTORY);
  const current = join(logsDir, UNCATEGORIZED_LOG_DIRECTORY);

  const legacyKind = await pathKind(legacy, stat);
  if (legacyKind === 'missing') return { status: 'absent', warnings };
  if (legacyKind !== 'directory') {
    return { status: 'failed', warnings: [`migration: ${legacy} 不是目录，步骤 1 跳过`] };
  }

  if (await pathKind(current, stat) !== 'missing') {
    // 告警里点名两份目录：人工判断哪份要留，是运维的事，不是启动流程的事。
    return {
      status: 'conflict',
      warnings: [`migration: 旧日志目录 ${legacy} 与 ${current} 同时存在，跳过改名，两边都不动`],
    };
  }

  try {
    await rename(legacy, current);
    return { status: 'renamed', warnings };
  } catch (error) {
    return { status: 'failed', warnings: [`migration: 日志目录改名失败（${error?.message ?? error}），继续启动`] };
  }
}

function rewriteProjectKeys(value, replacements) {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = rewriteProjectKeys(item, replacements);
      if (result.changed) changed = true;
      return result.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (value === null || typeof value !== 'object') return { value, changed: false };

  let changed = false;
  const next = {};
  for (const [key, item] of Object.entries(value)) {
    // 先认"以 project 键为名的对象成员"（`projects: {'io-workbench-default': …}`，
    // SSH profile 文档就是这么存的），改名时把值原样带走。
    const renamedKey = replacements.has(key) ? replacements.get(key) : key;
    if (renamedKey !== key) {
      changed = true;
      if (Object.prototype.hasOwnProperty.call(next, renamedKey)) {
        throw new Error(`键 ${renamedKey} 已存在，拒绝覆盖`);
      }
    }
    const result = rewriteProjectKeys(item, replacements);
    if (result.changed) changed = true;
    next[renamedKey] = result.value;
  }
  // 再认"以 projectKey 为值的字段"。
  if (typeof next.projectKey === 'string' && replacements.has(next.projectKey)) {
    next.projectKey = replacements.get(next.projectKey);
    changed = true;
  }
  return { value: changed ? next : value, changed };
}

/**
 * 步骤 2：把四份 SSH 文档里的旧键改成 `uncategorized`，逐文件独立成败。
 *
 * 按契约原样复用 `JsonFileDocumentStore` 读、`writeFileAtomically` 写；没有旧值的文件
 * 不写回，所以第二次运行整步是零写入。
 *
 * @returns {Promise<{ ok: boolean, rewritten: string[], warnings: string[] }>}
 */
export async function migrateSshDocuments({
  sshDir,
  targets = SSH_DOCUMENTS,
  readDocument,
  writeDocument,
  fs,
} = {}) {
  const warnings = [];
  const rewritten = [];
  if (typeof sshDir !== 'string' || sshDir.length === 0) {
    return { ok: false, rewritten, warnings: ['migration: SSH 目录未配置，步骤 2 跳过'] };
  }

  const replacements = new Map([[LEGACY_PROJECT_KEY, UNCATEGORIZED_PROJECT_KEY]]);
  for (const name of targets) {
    const path = join(sshDir, name);
    try {
      const document = readDocument
        ? await readDocument(path)
        : await new JsonFileDocumentStore({ path, ...(fs === undefined ? {} : { fs }) }).read();
      if (document === undefined) continue;
      const result = rewriteProjectKeys(document, replacements);
      if (!result.changed) continue;
      if (writeDocument) await writeDocument(path, result.value);
      else {
        await writeFileAtomically({
          path,
          text: JSON.stringify(result.value),
          ...(fs === undefined ? {} : { fs }),
        });
      }
      rewritten.push(name);
    } catch (error) {
      // 单文件失败不阻断其它文件，也不阻断启动。
      warnings.push(`migration: ${basename(path)} 改写失败（${error?.code ?? error?.message ?? error}），跳过该文件`);
    }
  }
  return { ok: warnings.length === 0, rewritten, warnings };
}

/**
 * 三步迁移的入口：标记存在即整体跳过。
 *
 * @param {{
 *   dataDir?: string,
 *   logsDir?: string,
 *   sshDir?: string,
 *   now?: () => number,
 *   warn?: (message: string) => void,
 *   rename?: Function,
 *   stat?: Function,
 *   readDocument?: Function,
 *   writeDocument?: Function,
 *   writeFile?: Function,
 *   fs?: object,
 * }} options
 * @returns {Promise<{ skipped: boolean, markerWritten: boolean, logDirectory: string, rewritten: string[], warnings: string[] }>}
 */
export async function runUncategorizedMigration({
  dataDir,
  logsDir,
  sshDir,
  now = Date.now,
  warn = () => {},
  rename,
  stat,
  readDocument,
  writeDocument,
  writeFile,
  fs,
} = {}) {
  const warnings = [];
  const report = (message) => {
    warnings.push(message);
    try {
      warn(message);
    } catch {
      // 日志后端自己炸了也不能拖住启动。
    }
  };

  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    report('migration: 数据目录未配置，整体跳过');
    return { skipped: true, markerWritten: false, logDirectory: 'absent', rewritten: [], warnings };
  }

  const markerPath = join(dataDir, MIGRATION_MARKER_FILE);
  const markerStore = new JsonFileDocumentStore({ path: markerPath, ...(fs === undefined ? {} : { fs }) });
  try {
    const marker = await markerStore.read();
    if (marker !== undefined) {
      return { skipped: true, markerWritten: false, logDirectory: 'absent', rewritten: [], warnings };
    }
  } catch (error) {
    // 标记读不出来按"没写过"处理：重跑三步是幂等的，比让启动卡住划算。
    report(`migration: 标记文件读不出来（${error?.code ?? error?.message ?? error}），按未迁移处理`);
  }

  const logs = await migrateLogDirectory({ logsDir: logsDir ?? join(dirname(dataDir), 'logs'), rename, stat });
  for (const message of logs.warnings) report(message);

  const ssh = await migrateSshDocuments({
    sshDir: sshDir ?? join(dataDir, 'ssh'),
    readDocument,
    writeDocument,
    fs,
  });
  for (const message of ssh.warnings) report(message);

  let markerWritten = false;
  // 冲突（旧新并存）按契约算"步骤 1 成功"：它是有意的跳过，不是失败。
  const step1Ok = logs.status === 'renamed' || logs.status === 'absent' || logs.status === 'conflict';
  if (step1Ok && ssh.ok) {
    try {
      const text = JSON.stringify({ doneAt: now(), version: MIGRATION_VERSION });
      if (writeFile) await writeFile(markerPath, text);
      else await writeFileAtomically({ path: markerPath, text, ...(fs === undefined ? {} : { fs }) });
      markerWritten = true;
    } catch (error) {
      report(`migration: 标记写入失败（${error?.code ?? error?.message ?? error}），下次启动重跑`);
    }
  } else {
    report('migration: 步骤 1/2 未全部成功，不写标记，下次启动重跑');
  }

  return { skipped: false, markerWritten, logDirectory: logs.status, rewritten: ssh.rewritten, warnings };
}


// ---------------------------------------------------------------- 改名 Skylight：CLI 启动器偏好迁移

/** 环境里的用户主目录优先于 os.homedir()，测试可用 HOME/USERPROFILE 隔离。 */
function homeFromEnv(env) {
  if (typeof env?.HOME === 'string' && env.HOME.trim() !== '') return env.HOME.trim();
  if (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim() !== '') return env.USERPROFILE.trim();
  return homedir();
}

/**
 * 新 CLI 启动器偏好文件：Windows `%LOCALAPPDATA%\skylight-cli\launcher.json`，
 * 其它平台 `~/.skylight-cli/launcher.json`。
 */
export function resolveLauncherPrefsFile({
  env = process.env,
  platform = process.platform,
  home = homeFromEnv(env),
} = {}) {
  if (platform === 'win32') {
    const configured = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    const base = configured !== '' ? configured : join(home, 'AppData', 'Local');
    return join(base, 'skylight-cli', 'launcher.json');
  }
  return join(home, '.skylight-cli', 'launcher.json');
}

/** 改名前的启动器偏好文件（只迁移 `launcher.json`；旧目录里的 `cli-*.json` 是临时接头，不动）。 */
export function resolveLegacyLauncherPrefsFile({
  env = process.env,
  platform = process.platform,
  home = homeFromEnv(env),
} = {}) {
  if (platform === 'win32') {
    const configured = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    const base = configured !== '' ? configured : join(home, 'AppData', 'Local');
    return join(base, 'dsh-serial-log', 'launcher.json');
  }
  return join(home, '.dsh-serial-log', 'launcher.json');
}

/**
 * 一次性迁移用户记住的启动器选择（`launcher.json`）：
 * - 新位置已有文件：跳过（不覆盖）；
 * - 旧位置没有文件：跳过；
 * - 同盘 rename 成功：移走，旧目录里的其它临时文件原样保留；
 * - rename 失败（跨卷/权限等）：退化为复制，且**不删旧文件**；
 * - 任何失败只告警并返回结果，绝不抛给启动流程。幂等。
 *
 * @returns {Promise<{ status: 'moved'|'copied'|'skipped-new-exists'|'absent'|'failed', warnings: string[] }>}
 */
export async function migrateLauncherPrefs({
  env = process.env,
  platform = process.platform,
  home = homeFromEnv(env),
  oldFile = resolveLegacyLauncherPrefsFile({ env, platform, home }),
  newFile = resolveLauncherPrefsFile({ env, platform, home }),
  stat = nodeStat,
  mkdir = nodeMkdir,
  rename = nodeRename,
  copyFile = nodeCopyFile,
  warn = () => {},
} = {}) {
  const warnings = [];
  const report = (message) => {
    warnings.push(message);
    try {
      warn(message);
    } catch {
      // 告警后端失败也不能拖住迁移/启动。
    }
  };
  const exists = async (target) => {
    try {
      await stat(target);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  };
  try {
    if (await exists(newFile)) return { status: 'skipped-new-exists', warnings };
  } catch (error) {
    report(`launcher 偏好迁移跳过：新位置检查失败（${error?.code ?? error?.message ?? error}）`);
    return { status: 'failed', warnings };
  }
  try {
    if (!(await exists(oldFile))) return { status: 'absent', warnings };
  } catch (error) {
    report(`launcher 偏好迁移跳过：旧位置检查失败（${error?.code ?? error?.message ?? error}）`);
    return { status: 'failed', warnings };
  }
  let renameError;
  try {
    await mkdir(dirname(newFile), { recursive: true });
    await rename(oldFile, newFile);
    return { status: 'moved', warnings };
  } catch (error) {
    renameError = error;
  }
  try {
    await mkdir(dirname(newFile), { recursive: true });
    await copyFile(oldFile, newFile);
    report(`launcher 偏好迁移：rename 失败（${renameError?.code ?? renameError?.message ?? renameError}），已复制到新位置并保留旧文件`);
    return { status: 'copied', warnings };
  } catch (copyError) {
    report(`launcher 偏好迁移失败（rename: ${renameError?.code ?? renameError?.message ?? renameError}; copy: ${copyError?.code ?? copyError?.message ?? copyError}），继续启动`);
    return { status: 'failed', warnings };
  }
}

export { LEGACY_PROJECT_KEY, UNCATEGORIZED_PROJECT_KEY };


// ---------------------------------------------------------------- 存储根迁出 .dsh：旧数据一次性迁移

/** 迁移完成标记：写在新存储根根目录，第二次启动直接跳过（冲突已告警过也不重复告警）。 */
export const STORAGE_MIGRATION_MARKER_FILE = 'storage-root-migration.json';
export const STORAGE_MIGRATION_VERSION = 1;

/** 复制回退的互斥锁文件名（只锁住 staging copy + promote + 删旧源这一小段）。 */
const STORAGE_MIGRATION_LOCK_FILE = '.storage-root-migration.lock';
const STORAGE_LOCK_WAIT_MS = 10_000;
const STORAGE_LOCK_POLL_MS = 25;
/** 只用于 pid 缺失/锁记录损坏的旧格式：正常锁按持有进程是否存活判 stale。 */
const STORAGE_LOCK_STALE_MS = 30_000;

/**
 * 旧存储根：`~/.dsh/storages/io-workbench`（`ssh` / `logs` 的父目录）。
 *
 * 刻意**不读** `DSH_HOME`：它属于已退役的 DSH 插件层，不能决定新根，也不作为旧源线索——
 * 旧源位置固定，避免一个残留环境变量把迁移指向别处。
 */
export function resolveLegacyStorageRoot({ home = homedir() } = {}) {
  return join(home, '.dsh', 'storages', 'io-workbench');
}

function errorLabel(error) {
  return error?.code ?? error?.message ?? error;
}

function normalizeStoragePath(value, platform) {
  return platform === 'win32' ? value.toLowerCase() : value;
}

/** 已存在路径先 realpath（把 symlink 解析到真实位置）；不存在时退回绝对路径。 */
async function canonicalStoragePath(target, realpath) {
  const absolute = resolvePath(target);
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

async function sameStoragePath(left, right, platform, realpath) {
  const a = normalizeStoragePath(await canonicalStoragePath(left, realpath), platform);
  const b = normalizeStoragePath(await canonicalStoragePath(right, realpath), platform);
  return a === b;
}

function isStrictlyInside(child, parent, platform) {
  const c = normalizeStoragePath(child, platform);
  const p = normalizeStoragePath(parent, platform);
  if (c === p) return false;
  const base = p.endsWith(pathSep) ? p : `${p}${pathSep}`;
  return c.startsWith(base);
}

/** 标记必须版本与字段形状都对才可信；损坏/旧版本一律按未迁移处理，不能静默跳过。 */
function isValidStorageMigrationMarker(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && value.version === STORAGE_MIGRATION_VERSION
    && typeof value.doneAt === 'number' && Number.isFinite(value.doneAt)
    && typeof value.ssh === 'string' && value.ssh.length > 0
    && typeof value.logs === 'string' && value.logs.length > 0;
}

async function readStorageMigrationMarker(markerPath, readFile) {
  try {
    return isValidStorageMigrationMarker(JSON.parse(await readFile(markerPath, 'utf8')));
  } catch {
    // ENOENT / 半截 / 损坏 / 非 JSON：按未迁移处理，重跑迁移是幂等的。
    return false;
  }
}

/** 目录状态：missing / empty / data / other（普通文件等）/ unknown（stat 失败）/ unreadable（readdir 失败）。 */
async function inspectStorageDirectory(target, stat, readdir) {
  try {
    const info = await stat(target);
    if (!info.isDirectory()) return 'other';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'unknown';
  }
  try {
    const entries = await readdir(target);
    return entries.length > 0 ? 'data' : 'empty';
  } catch {
    return 'unreadable';
  }
}

function stagingSuffix() {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
}

/** 持锁进程是否还活着；EPERM 说明进程存在但无信号权限，按活着处理。 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function readStorageLockRecord(lockPath) {
  try {
    const value = JSON.parse(await nodeReadFile(lockPath, 'utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function storageLockIdentity(lockPath) {
  try {
    const info = await nodeStat(lockPath);
    return { ino: info.ino, dev: info.dev, size: info.size, mtimeMs: info.mtimeMs };
  } catch (error) {
    // 只有“锁已消失”返回 null；其它错误（如 EACCES）抛给调用方按失败处理，
    // 不能在轮询里当成“已被清理”继续空转。
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function sameLockIdentity(left, right) {
  return left !== undefined && right !== null
    && left.ino === right.ino && left.dev === right.dev
    && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

/**
 * 退役一把已判定 stale 的锁：先原子 rename 到本进程独占的名字，再核对移走的确实是
 * 判定 stale 时取到身份的那份文件（inode/dev/size/mtime 指纹，token 兜底）。锁若在
 * 判定之后被别人换成新锁，rename 可能搬走新锁——核对失败就放回原位，绝不误删活锁。
 * 多个等待者同时清理同一把死锁时只有一个 rename 成功，其余拿到 ENOENT，按“已被别人
 * 清理”继续。
 *
 * 返回 'retired' | 'restored' | 'dropped'；rename 自身的失败（如目录不可写）抛给调用方。
 */
async function retireStaleStorageLock(lockPath, stale) {
  const retiredPath = `${lockPath}.stale-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
  await nodeRename(lockPath, retiredPath);
  let same = stale.identity === undefined && typeof stale.token !== 'string';
  try {
    if (sameLockIdentity(stale.identity, await storageLockIdentity(retiredPath))) same = true;
  } catch {
    same = false;
  }
  if (!same && typeof stale.token === 'string') {
    const record = await readStorageLockRecord(retiredPath);
    same = record !== null && record.token === stale.token;
  }
  if (!same) {
    let restored = false;
    try {
      // 用 link（而不是 rename）放回：lockPath 若已被第三者占用，link 会 EEXIST，
      // 不会像 rename 那样覆盖别人的新锁。
      await nodeLink(retiredPath, lockPath);
      restored = true;
    } catch {
      // 原位已被占用或文件系统不支持硬链接：放不回去，删掉退役副本；互斥退化为
      // “短暂双持有”，但 staging/promote 冲突检查仍保证不丢数据（与无锁时代同一兜底）。
    }
    try {
      await nodeRm(retiredPath, { force: true });
    } catch {
      // 残渣可忽略：身份已核对，要防的“误删别人新锁”没发生。
    }
    return restored ? 'restored' : 'dropped';
  }
  try {
    await nodeRm(retiredPath, { force: true });
  } catch {
    // 退役副本删不掉只是残渣；真正要防的“误删别人新锁”已经由身份核对挡住。
  }
  return 'retired';
}

/**
 * 复制回退用的独占锁：两个进程同时走跨盘 copy 时，只有一个做 copy+promote+删旧源，
 * 另一个等它释放后重查标记/旧源直接收尾。锁文件只用 node 原生 fs，避免测试注入的
 * rename/writeFile 钩子把锁本身也弄坏。
 *
 * stale 判定按「持锁进程是否还活着」：活着的持有者哪怕 copy 超过 30s 也不会被抢锁；
 * 崩溃留下的死锁（pid 不存在）可立即清理，不必干等 stale 阈值。只有 pid 缺失/记录
 * 损坏的旧格式才退回 mtime 30s。释放时校验 token 归属，绝不删除别人接管的锁。
 *
 * 关于「等待期间心跳刷新 mtime」（评审 N1）：本实现以 pid 存活判定作为等价实现，
 * 不做字面心跳——只要持锁进程活着，mtime 再旧也不会被抢（copy 超过 30s 安全）；
 * 进程死了则立即可清，比心跳更早。pid 被无关进程复用或持锁者变成僵尸时按“活着”
 * 处理：等待方到 `waitMs` 上限后跳过本次迁移（旧源不动、不写标记），不会破坏数据。
 */
async function acquireStorageMigrationLock({ newRoot, report, sleep, waitMs = STORAGE_LOCK_WAIT_MS }) {
  const lockPath = join(newRoot, STORAGE_MIGRATION_LOCK_FILE);
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await nodeMkdir(newRoot, { recursive: true });
      await nodeWriteFile(lockPath, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), {
        encoding: 'utf8',
        flag: 'wx',
      });
      return async () => {
        try {
          const record = await readStorageLockRecord(lockPath);
          // 只删自己的锁：锁已被清理或被他人接管时归属已变，误删会打破别人的互斥。
          if (record !== null && record.token === token) await nodeRm(lockPath, { force: true });
        } catch {
          // 锁释放失败不能拖住启动；死锁由 pid 存活检查兜底。
        }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        report(`存储根迁移：无法创建迁移锁 ${lockPath}（${errorLabel(error)}），跳过本次迁移，继续启动`);
        return null;
      }
    }
    // 先取身份、再读记录：反过来会留下一个危险窗口——读到旧死锁记录后锁文件被换成
    // 别人的新锁，随后 stat 拿到的就是新锁的身份，rename 退役后身份核对反而“通过”，
    // 误删活锁。先 stat 则最坏情况是读到新记录（活 pid，不清理）或退役后身份不符（放回）。
    let identity;
    try {
      identity = await storageLockIdentity(lockPath);
    } catch (error) {
      report(`存储根迁移：检查迁移锁失败（${lockPath}，${errorLabel(error)}），跳过本次迁移，继续启动`);
      return null;
    }
    if (identity === null) continue; // 已被别的等待者清理。
    const record = await readStorageLockRecord(lockPath);
    let stale = null;
    if (record !== null && Number.isInteger(record.pid)) {
      if (!isProcessAlive(record.pid)) stale = { token: record.token, identity };
    } else if (Date.now() - identity.mtimeMs > STORAGE_LOCK_STALE_MS) {
      // 记录损坏/缺 pid 的旧格式：按 mtime 兜底（身份取自记录读取前的同一份文件）。
      stale = { identity };
    }
    if (stale !== null) {
      try {
        await retireStaleStorageLock(lockPath, stale);
        continue;
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        report(`存储根迁移：清理失效迁移锁失败（${lockPath}，${errorLabel(error)}），跳过本次迁移，继续启动`);
        return null;
      }
    }
    if (Date.now() >= deadline) {
      report(`存储根迁移：等待迁移锁超时（${lockPath}），跳过本次迁移，继续启动`);
      return null;
    }
    await sleep(STORAGE_LOCK_POLL_MS);
  }
}

/**
 * 迁移一对目录（ssh 或 logs）。并发安全的关键约束：
 * - 同路径（realpath 比较）/ 嵌套重叠：不迁、不删、告警跳过；
 * - 旧源不存在 / 空目录：无事可做；
 * - 新目录不存在或为空、旧源有数据：同盘 rename；失败走 copy 回退；
 * - copy 回退先复制到本进程独有的 staging 目录，全部成功后再 rename staging → target；
 *   回滚只清 staging，绝不删除 target（它可能属于另一进程已完成的迁移）；
 * - rename 失败后先看 target 是否已有数据（另一进程已完成）→ 直接收尾，不复制、不回滚；
 * - 新位置是文件 / stat 或 readdir 失败：返回 failed（不写标记，下次重试），不覆盖；
 * - 新旧都有数据：不覆盖、不合并，告警并保留旧源。
 */
async function migrateStorageDirectory({
  label,
  legacyDir,
  targetDir,
  platform,
  newRoot,
  markerPath,
  lockWaitMs,
  stat,
  readdir,
  mkdir,
  rename,
  cp,
  rm,
  rmdir,
  realpath,
  readFile,
  report,
  sleep,
}) {
  if (await sameStoragePath(legacyDir, targetDir, platform, realpath)) return { status: 'same' };

  const legacyCanon = await canonicalStoragePath(legacyDir, realpath);
  const targetCanon = await canonicalStoragePath(targetDir, realpath);
  if (isStrictlyInside(targetCanon, legacyCanon, platform) || isStrictlyInside(legacyCanon, targetCanon, platform)) {
    report(`存储根迁移：${label} 新旧路径重叠（${legacyDir} ↔ ${targetDir}），跳过迁移，不迁不删`);
    return { status: 'overlap' };
  }

  /**
   * 目标已有数据、旧源也还在：可能是另一进程刚 promote 完、还没删旧源的窗口（N-8）。
   * 先看标记；没有标记但迁移锁存在时，等持锁进程在锁内删完旧源再判：旧源已消失就按
   * completed-by-other 收尾，仍是数据才算真冲突。没有锁就是普通冲突，不走等待。
   * 等锁超时按 failed 处理（不写标记，下次启动重试），不把「可能仍在迁移」误判成冲突。
   */
  const settleBothSidesHaveData = async () => {
    if (await readStorageMigrationMarker(markerPath, readFile)) return { status: 'completed-by-other' };
    let lockPresent = true;
    try {
      await nodeStat(join(newRoot, STORAGE_MIGRATION_LOCK_FILE));
    } catch (error) {
      if (error?.code === 'ENOENT') lockPresent = false;
    }
    if (lockPresent) {
      const release = await acquireStorageMigrationLock({ newRoot, report, sleep, waitMs: lockWaitMs });
      if (release === null) return { status: 'failed' };
      try {
        if (await readStorageMigrationMarker(markerPath, readFile)) return { status: 'completed-by-other' };
        const legacyFinal = await inspectStorageDirectory(legacyDir, stat, readdir);
        if (legacyFinal === 'missing' || legacyFinal === 'empty') return { status: 'completed-by-other' };
        if (legacyFinal !== 'data') {
          report(`存储根迁移：旧 ${label} 路径 ${legacyDir} 状态异常（${legacyFinal}），跳过，继续启动`);
          return { status: 'failed' };
        }
      } finally {
        await release();
      }
    }
    report(`存储根迁移：旧 ${label} 目录 ${legacyDir} 与新 ${targetDir} 同时有数据，跳过迁移（不覆盖不合并），旧源不动`);
    return { status: 'conflict' };
  };

  const legacyState = await inspectStorageDirectory(legacyDir, stat, readdir);
  if (legacyState === 'missing' || legacyState === 'empty') return { status: 'absent' };
  if (legacyState === 'other') {
    report(`存储根迁移：旧 ${label} 路径 ${legacyDir} 不是目录，跳过，继续启动`);
    return { status: 'failed' };
  }
  if (legacyState !== 'data') {
    report(`存储根迁移：旧 ${label} 目录 ${legacyDir} 不可读（${legacyState}），跳过，继续启动`);
    return { status: 'failed' };
  }

  const targetState = await inspectStorageDirectory(targetDir, stat, readdir);
  if (targetState === 'data') {
    // 可能是另一进程刚完成迁移（旧源已被搬走）；先复核旧源再判冲突。
    const legacyAfter = await inspectStorageDirectory(legacyDir, stat, readdir);
    if (legacyAfter === 'missing' || legacyAfter === 'empty') return { status: 'completed-by-other' };
    if (legacyAfter !== 'data') {
      report(`存储根迁移：旧 ${label} 路径 ${legacyDir} 状态异常（${legacyAfter}），跳过，继续启动`);
      return { status: 'failed' };
    }
    return settleBothSidesHaveData();
  }
  if (targetState === 'other' || targetState === 'unknown' || targetState === 'unreadable') {
    report(`存储根迁移：新 ${label} 位置 ${targetDir} 不可用（${targetState}），不覆盖，继续启动（下次重试）`);
    return { status: 'failed' };
  }
  if (targetState === 'empty') {
    try {
      await rmdir(targetDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // 空目录可能刚被另一进程写入数据：再探一次，能收尾就收尾，否则如实失败。
        const after = await inspectStorageDirectory(targetDir, stat, readdir);
        if (after === 'data') {
          const legacyAfter = await inspectStorageDirectory(legacyDir, stat, readdir);
          if (legacyAfter === 'missing' || legacyAfter === 'empty') return { status: 'completed-by-other' };
          return settleBothSidesHaveData();
        }
        report(`存储根迁移：新 ${label} 空目录 ${targetDir} 清不掉（${errorLabel(error)}），跳过，继续启动`);
        return { status: 'failed' };
      }
    }
  }

  let renameError;
  try {
    await mkdir(dirname(targetDir), { recursive: true });
    await rename(legacyDir, targetDir);
    return { status: 'renamed' };
  } catch (error) {
    renameError = error;
  }

  // rename 失败（跨盘 EXDEV，或旧源已被另一进程移走后的 ENOENT）：
  // 先看目标是否已有完整数据（另一进程已完成）——是就直接收尾，绝不复制/回滚/删除它。
  const targetAfterRename = await inspectStorageDirectory(targetDir, stat, readdir);
  if (targetAfterRename === 'data') {
    const legacyAfter = await inspectStorageDirectory(legacyDir, stat, readdir);
    if (legacyAfter === 'missing' || legacyAfter === 'empty') return { status: 'completed-by-other' };
    if (legacyAfter !== 'data') {
      report(`存储根迁移：旧 ${label} 路径 ${legacyDir} 状态异常（${legacyAfter}），跳过，继续启动`);
      return { status: 'failed' };
    }
    return settleBothSidesHaveData();
  }
  if (targetAfterRename === 'other' || targetAfterRename === 'unknown' || targetAfterRename === 'unreadable') {
    report(`存储根迁移：新 ${label} 位置 ${targetDir} 不可用（${targetAfterRename}），不覆盖，继续启动（下次重试）`);
    return { status: 'failed' };
  }

  const releaseLock = await acquireStorageMigrationLock({ newRoot, report, sleep, waitMs: lockWaitMs });
  if (releaseLock === null) return { status: 'failed' };
  try {
    if (await readStorageMigrationMarker(markerPath, readFile)) return { status: 'completed-by-other' };

    const legacyInLock = await inspectStorageDirectory(legacyDir, stat, readdir);
    if (legacyInLock === 'missing' || legacyInLock === 'empty') {
      const targetInLock = await inspectStorageDirectory(targetDir, stat, readdir);
      return { status: targetInLock === 'data' ? 'completed-by-other' : 'absent' };
    }
    if (legacyInLock !== 'data') {
      report(`存储根迁移：旧 ${label} 路径 ${legacyDir} 状态异常（${legacyInLock}），跳过，继续启动`);
      return { status: 'failed' };
    }

    const targetInLock = await inspectStorageDirectory(targetDir, stat, readdir);
    if (targetInLock === 'data') {
      report(`存储根迁移：旧 ${label} 目录 ${legacyDir} 与新 ${targetDir} 同时有数据，跳过迁移（不覆盖不合并），旧源不动`);
      return { status: 'conflict' };
    }
    if (targetInLock === 'empty') {
      try {
        await rmdir(targetDir);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          report(`存储根迁移：新 ${label} 空目录 ${targetDir} 清不掉（${errorLabel(error)}），跳过，继续启动`);
          return { status: 'failed' };
        }
      }
    } else if (targetInLock !== 'missing') {
      report(`存储根迁移：新 ${label} 位置 ${targetDir} 不可用（${targetInLock}），不覆盖，继续启动（下次重试）`);
      return { status: 'failed' };
    }

    const stagingDir = `${targetDir}.migrating-${stagingSuffix()}`;
    try {
      await mkdir(dirname(targetDir), { recursive: true });
      await cp(legacyDir, stagingDir, {
        recursive: true,
        force: false,
        errorOnExist: true,
        preserveTimestamps: true,
      });
    } catch (copyError) {
      let rollbackNote = '';
      try {
        await rm(stagingDir, { recursive: true, force: true });
      } catch (rollbackError) {
        rollbackNote = `；回滚 staging 也失败（${errorLabel(rollbackError)}），旧目录原样保留`;
      }
      const targetFinal = await inspectStorageDirectory(targetDir, stat, readdir);
      const legacyFinal = await inspectStorageDirectory(legacyDir, stat, readdir);
      if (targetFinal === 'data' && (legacyFinal === 'missing' || legacyFinal === 'empty')) {
        return { status: 'completed-by-other' };
      }
      report(
        `存储根迁移：${label} 迁移失败（rename: ${errorLabel(renameError)}; copy: ${errorLabel(copyError)}）`
        + `${rollbackNote}，继续启动`,
      );
      return { status: 'failed' };
    }

    try {
      await rename(stagingDir, targetDir);
    } catch (promoteError) {
      let rollbackNote = '';
      try {
        await rm(stagingDir, { recursive: true, force: true });
      } catch (rollbackError) {
        rollbackNote = `；清理 staging 也失败（${errorLabel(rollbackError)}）`;
      }
      const targetFinal = await inspectStorageDirectory(targetDir, stat, readdir);
      if (targetFinal === 'data') {
        const legacyFinal = await inspectStorageDirectory(legacyDir, stat, readdir);
        if (legacyFinal === 'missing' || legacyFinal === 'empty') return { status: 'completed-by-other' };
        report(`存储根迁移：旧 ${label} 目录 ${legacyDir} 与新 ${targetDir} 同时有数据，跳过迁移（不覆盖不合并），旧源不动`);
        return { status: 'conflict' };
      }
      report(
        `存储根迁移：${label} 复制完成但落到新位置失败（${errorLabel(promoteError)}）${rollbackNote}，`
        + '旧目录保留，继续启动',
      );
      return { status: 'failed' };
    }

    try {
      await rm(legacyDir, { recursive: true, force: true });
      return { status: 'copied' };
    } catch (deleteError) {
      report(
        `存储根迁移：${label} 已复制到 ${targetDir}，但旧目录 ${legacyDir} 删除失败（${errorLabel(deleteError)}），`
        + '旧副本保留，继续启动',
      );
      return { status: 'copied-kept-legacy' };
    }
  } finally {
    await releaseLock();
  }
}

/**
 * 首次启动迁移：把旧 `~/.dsh/storages/io-workbench/{ssh,logs}` 搬到 Skylight 存储根。
 *
 * 由主机启动路径在构造存储之前调用；只告警，绝不抛给启动流程。幂等：成功的迁移
 * 旧源已不存在；冲突/保留旧副本会写原子标记，第二次启动不再迁移也不再告警。
 * `migrateSsh` / `migrateLogs` 允许调用方按目录分别开关（显式传了 dataDir 就不迁 ssh，
 * 显式传了 logsDir 就不迁 logs）。任一侧被关掉时不写整体完成标记，避免后续默认启动
 * 把未迁的那一侧一起跳过。
 *
 * @returns {Promise<{
 *   skipped: boolean,
 *   markerWritten: boolean,
 *   ssh: string,
 *   logs: string,
 *   warnings: string[],
 *   newRoot: string,
 *   legacyRoot: string,
 *   markerPath: string,
 * }>}
 */
export async function migrateStorageRoot({
  env = process.env,
  platform = process.platform,
  home = homedir(),
  newRoot = resolveStorageRoot({ env, platform, home }),
  legacyRoot = resolveLegacyStorageRoot({ home }),
  migrateSsh = true,
  migrateLogs = true,
  now = Date.now,
  warn = () => {},
  lockWaitMs = STORAGE_LOCK_WAIT_MS,
  stat = nodeStat,
  readdir = nodeReaddir,
  mkdir = nodeMkdir,
  rename = nodeRename,
  cp = nodeCp,
  rm = nodeRm,
  rmdir = nodeRmdir,
  realpath = nodeRealpath,
  readFile = nodeReadFile,
  writeFile = nodeWriteFile,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
} = {}) {
  const warnings = [];
  const report = (message) => {
    warnings.push(message);
    try {
      warn(message);
    } catch {
      // 告警后端自己炸了也不能拖住启动。
    }
  };
  const markerPath = join(newRoot, STORAGE_MIGRATION_MARKER_FILE);
  if (await readStorageMigrationMarker(markerPath, readFile)) {
    return {
      skipped: true,
      markerWritten: false,
      ssh: 'skipped',
      logs: 'skipped',
      warnings,
      newRoot,
      legacyRoot,
      markerPath,
    };
  }

  // 新旧根同路径（含 symlink 指向同一处）交给逐目录 same 处理；新根落在旧根内部一律拒绝。
  // 祖先方向不整根拒绝（如 SKYLIGHT_HOME=$HOME）：安全边界由逐目录 realpath 判断兜底，
  // 只有目标目录与旧源子目录实际重叠时才报 overlap。
  const sameRoot = await sameStoragePath(legacyRoot, newRoot, platform, realpath);
  if (!sameRoot) {
    const legacyCanon = await canonicalStoragePath(legacyRoot, realpath);
    const newCanon = await canonicalStoragePath(newRoot, realpath);
    if (isStrictlyInside(newCanon, legacyCanon, platform)) {
      report(`存储根迁移：新存储根 ${newRoot} 与旧源 ${legacyRoot} 路径重叠（嵌套/包含），跳过迁移，不迁不删`);
      return {
        skipped: false,
        markerWritten: false,
        ssh: 'overlap',
        logs: 'overlap',
        warnings,
        newRoot,
        legacyRoot,
        markerPath,
      };
    }
  }

  const shared = {
    platform,
    newRoot,
    markerPath,
    lockWaitMs,
    stat,
    readdir,
    mkdir,
    rename,
    cp,
    rm,
    rmdir,
    realpath,
    readFile,
    report,
    sleep,
  };
  const ssh = migrateSsh
    ? await migrateStorageDirectory({
      ...shared,
      label: 'ssh',
      legacyDir: join(legacyRoot, 'ssh'),
      targetDir: join(newRoot, 'ssh'),
    })
    : { status: 'disabled' };
  const logs = migrateLogs
    ? await migrateStorageDirectory({
      ...shared,
      label: 'logs',
      legacyDir: join(legacyRoot, 'logs'),
      targetDir: join(newRoot, 'logs'),
    })
    : { status: 'disabled' };

  const statuses = [ssh.status, logs.status];
  const migrated = statuses.some((status) => ['renamed', 'copied', 'copied-kept-legacy', 'completed-by-other'].includes(status));
  const failed = statuses.some((status) => status === 'failed' || status === 'overlap');
  const allNoop = statuses.every((status) => ['absent', 'same', 'disabled'].includes(status));
  const disabled = statuses.includes('disabled');
  if (failed && migrated) {
    report(`存储根迁移部分完成（ssh: ${ssh.status}，logs: ${logs.status}）；失败的目录保留旧源，下次启动重试`);
  }

  let markerWritten = false;
  // 全新（无事可做）、同路径、全禁用不写标记；迁移过或有冲突时写，保证第二次启动不再告警。
  // 任一侧 disabled 也不写：标记是整体的，写了会让后续默认启动把未迁的那侧一起跳过（N-1r）。
  if (!failed && !allNoop && !disabled) {
    if (await readStorageMigrationMarker(markerPath, readFile)) {
      // 另一进程已经写好有效标记，不重复写。
    } else {
      try {
        const text = JSON.stringify({
          version: STORAGE_MIGRATION_VERSION,
          doneAt: now(),
          ssh: ssh.status,
          logs: logs.status,
        });
        await writeFileAtomically({
          path: markerPath,
          text,
          fs: {
            readFile: nodeReadFile,
            writeFile,
            rename: nodeRename,
            mkdir: nodeMkdir,
            chmod: nodeChmod,
          },
        });
        markerWritten = true;
      } catch (error) {
        report(`存储根迁移：标记文件写入失败（${errorLabel(error)}），下次启动会重新检查`);
      }
    }
  }

  return {
    skipped: false,
    markerWritten,
    ssh: ssh.status,
    logs: logs.status,
    warnings,
    newRoot,
    legacyRoot,
    markerPath,
  };
}
