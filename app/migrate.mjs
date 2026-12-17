import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import {
  copyFile as nodeCopyFile,
  cp as nodeCp,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  readdir as nodeReaddir,
  rename as nodeRename,
  rm as nodeRm,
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

/**
 * 旧存储根：`~/.dsh/storages/io-workbench`（`ssh` / `logs` 的父目录）。
 *
 * 刻意**不读** `DSH_HOME`：它属于已退役的 DSH 插件层，不能决定新根，也不作为旧源线索——
 * 旧源位置固定，避免一个残留环境变量把迁移指向别处。
 */
export function resolveLegacyStorageRoot({ home = homedir() } = {}) {
  return join(home, '.dsh', 'storages', 'io-workbench');
}

function sameStoragePath(left, right, platform) {
  const a = resolvePath(left);
  const b = resolvePath(right);
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function errorLabel(error) {
  return error?.code ?? error?.message ?? error;
}

/**
 * 迁移一对目录（ssh 或 logs）。规则与 `migrateLogDirectory` 同风格：
 * - 同路径：不迁、不删；
 * - 旧源不存在 / 空目录：无事可做；
 * - 新目录不存在或为空、旧源有数据：同盘 rename；失败退化为 copy + 删；
 * - 新旧都有数据：不覆盖、不合并，告警并保留旧源；
 * - 任何失败只告警，回滚半成品，旧源不动。
 */
async function migrateStorageDirectory({
  label,
  legacyDir,
  targetDir,
  platform,
  stat,
  readdir,
  mkdir,
  rename,
  cp,
  rm,
  report,
}) {
  if (sameStoragePath(legacyDir, targetDir, platform)) return { status: 'same' };

  const legacyKind = await pathKind(legacyDir, stat);
  if (legacyKind === 'missing') return { status: 'absent' };
  if (legacyKind !== 'directory') {
    report(`存储根迁移：旧 ${label} 路径 ${legacyDir} 不是目录（${legacyKind}），跳过，继续启动`);
    return { status: 'failed' };
  }
  let legacyEntries;
  try {
    legacyEntries = await readdir(legacyDir);
  } catch (error) {
    report(`存储根迁移：旧 ${label} 目录 ${legacyDir} 读不出来（${errorLabel(error)}），跳过，继续启动`);
    return { status: 'failed' };
  }
  if (legacyEntries.length === 0) return { status: 'absent' };

  const targetKind = await pathKind(targetDir, stat);
  if (targetKind === 'other' || targetKind === 'unknown') {
    report(`存储根迁移：新 ${label} 位置 ${targetDir} 不可用（${targetKind}），不覆盖，继续用新根`);
    return { status: 'conflict' };
  }
  if (targetKind === 'directory') {
    let targetEntries;
    try {
      targetEntries = await readdir(targetDir);
    } catch (error) {
      report(`存储根迁移：新 ${label} 目录 ${targetDir} 读不出来（${errorLabel(error)}），不覆盖，继续用新根`);
      return { status: 'failed' };
    }
    if (targetEntries.length > 0) {
      report(`存储根迁移：旧 ${label} 目录 ${legacyDir} 与新 ${targetDir} 同时有数据，跳过迁移（不覆盖不合并），旧源不动`);
      return { status: 'conflict' };
    }
    // 空的新目录先清掉：Windows 上 rename 不能覆盖已存在目录，copy 也要求目标不存在。
    try {
      await rm(targetDir, { recursive: true, force: true });
    } catch (error) {
      report(`存储根迁移：新 ${label} 空目录 ${targetDir} 清不掉（${errorLabel(error)}），跳过，继续启动`);
      return { status: 'failed' };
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

  // 跨盘（EXDEV）或其它 rename 失败：退化为 copy + 删；copy 失败要回滚半成品。
  try {
    await mkdir(dirname(targetDir), { recursive: true });
    await cp(legacyDir, targetDir, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
    });
  } catch (copyError) {
    let rollbackNote = '';
    try {
      await rm(targetDir, { recursive: true, force: true });
    } catch (rollbackError) {
      rollbackNote = `；回滚新目录也失败（${errorLabel(rollbackError)}），旧目录原样保留`;
    }
    report(
      `存储根迁移：${label} 迁移失败（rename: ${errorLabel(renameError)}; copy: ${errorLabel(copyError)}）`
      + `${rollbackNote}，继续启动`,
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
}

/**
 * 首次启动迁移：把旧 `~/.dsh/storages/io-workbench/{ssh,logs}` 搬到 Skylight 存储根。
 *
 * 由主机启动路径在构造存储之前调用；只告警，绝不抛给启动流程。幂等：成功的迁移
 * 旧源已不存在；冲突/保留旧副本会写标记，第二次启动不再迁移也不再告警。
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
  now = Date.now,
  warn = () => {},
  stat = nodeStat,
  readdir = nodeReaddir,
  mkdir = nodeMkdir,
  rename = nodeRename,
  cp = nodeCp,
  rm = nodeRm,
  readFile = nodeReadFile,
  writeFile = nodeWriteFile,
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
  let alreadyMigrated = false;
  try {
    const parsed = JSON.parse(await readFile(markerPath, 'utf8'));
    alreadyMigrated = parsed !== null && typeof parsed === 'object';
  } catch {
    // ENOENT 或半截标记：按"没迁过"处理；迁移本身幂等，重跑不会丢数据。
  }
  if (alreadyMigrated) {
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

  const shared = { platform, stat, readdir, mkdir, rename, cp, rm, report };
  const ssh = await migrateStorageDirectory({
    ...shared,
    label: 'ssh',
    legacyDir: join(legacyRoot, 'ssh'),
    targetDir: join(newRoot, 'ssh'),
  });
  const logs = await migrateStorageDirectory({
    ...shared,
    label: 'logs',
    legacyDir: join(legacyRoot, 'logs'),
    targetDir: join(newRoot, 'logs'),
  });

  const statuses = [ssh.status, logs.status];
  const migrated = statuses.some((status) => ['renamed', 'copied', 'copied-kept-legacy'].includes(status));
  const failed = statuses.includes('failed');
  const allNoop = statuses.every((status) => status === 'absent' || status === 'same');
  if (failed && migrated) {
    report(`存储根迁移部分完成（ssh: ${ssh.status}，logs: ${logs.status}）；失败的目录保留旧源，下次启动重试`);
  }

  let markerWritten = false;
  // 全新（两处都无事可做）或同路径不写标记；迁移过或有冲突时写，保证第二次启动不再告警。
  if (!failed && !allNoop) {
    try {
      await mkdir(newRoot, { recursive: true });
      const text = JSON.stringify({
        version: STORAGE_MIGRATION_VERSION,
        doneAt: now(),
        ssh: ssh.status,
        logs: logs.status,
      });
      await writeFile(markerPath, text, 'utf8');
      markerWritten = true;
    } catch (error) {
      report(`存储根迁移：标记文件写入失败（${errorLabel(error)}），下次启动会重新检查`);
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
