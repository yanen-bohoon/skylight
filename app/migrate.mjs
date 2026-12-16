import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { copyFile as nodeCopyFile, mkdir as nodeMkdir, rename as nodeRename, stat as nodeStat } from 'node:fs/promises';
import { JsonFileDocumentStore, writeFileAtomically } from '../host/ssh-storage.js';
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
