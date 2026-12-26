import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { resolveStorageRoot } from './storage-paths.js';
import {
  chmod as nodeChmod,
  link as nodeLink,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  rename as nodeRename,
  rm as nodeRm,
  rmdir as nodeRmdir,
  stat as nodeStat,
  writeFile as nodeWriteFile,
} from 'node:fs/promises';

/**
 * Storage primitives shared by the SSH key/profile/host-key deep modules, plus
 * the single assembly entry (`createSshStorage`) the composition root calls.
 *
 * The SSH key layer never writes a private key in clear text. Concrete stores
 * only see opaque serialized strings: the key layer encrypts private key
 * material before handing a value to a store, and validates the shape again on
 * read. A host may inject a custom secret store or
 * a test double without changing the key/profile/host-key modules.
 */

const DEFAULT_FILE_MODE = 0o600;
const SECRETS_DOCUMENT_VERSION = 1;

/** Error with a stable SSH storage error code. */
export class SshStorageError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SshStorageError';
    this.code = code;
    this.details = details;
  }
}

function isENOENT(error) {
  return error !== null && typeof error === 'object' && error.code === 'ENOENT';
}

function randomTempId() {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
}

const DEFAULT_FILE_SYSTEM = {
  readFile: nodeReadFile,
  writeFile: nodeWriteFile,
  rename: nodeRename,
  mkdir: nodeMkdir,
  chmod: nodeChmod,
};

function assertFileSystem(fileSystem) {
  if (fileSystem === null || typeof fileSystem !== 'object') {
    throw new TypeError('SSH storage requires a file system object');
  }
  for (const name of ['readFile', 'writeFile', 'rename', 'mkdir', 'chmod']) {
    if (typeof fileSystem[name] !== 'function') {
      throw new TypeError(`SSH storage file system must provide ${name}()`);
    }
  }
}

function assertPath(value, name = 'path') {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`SSH storage ${name} must be a non-empty string`);
  }
  return value;
}

/**
 * Replace a text file atomically: write a sibling temporary file, then rename it
 * over the target, so a concurrent reader sees either the old or the new
 * content — never a half-written file.
 *
 * The document store below is the original user of this; the serial CLI
 * discovery file needs the same guarantee (another host may be replacing its
 * own file at the same instant), so it is one shared implementation rather
 * than a second copy.
 *
 * @param {{
 *   path: string,
 *   text: string,
 *   directoryMode?: number | null,
 *   fileMode?: number,
 *   fs?: object,
 *   tmpIdFactory?: () => string,
 * }} options
 * @returns {Promise<void>}
 */
export async function writeFileAtomically({
  path: targetPath,
  text,
  directoryMode = null,
  fileMode = DEFAULT_FILE_MODE,
  fs = DEFAULT_FILE_SYSTEM,
  tmpIdFactory = randomTempId,
} = {}) {
  assertPath(targetPath, 'path');
  if (typeof text !== 'string') throw new TypeError('atomic write requires the file text');
  const directory = dirname(targetPath);
  const temporaryPath = `${targetPath}.${tmpIdFactory()}.tmp`;
  await fs.mkdir(directory, { recursive: true, ...(directoryMode === null ? {} : { mode: directoryMode }) });
  if (directoryMode !== null) {
    try {
      await fs.chmod(directory, directoryMode);
    } catch {
      // Windows has no POSIX mode to enforce; the directory inherits the
      // current user's profile ACL instead.
    }
  }
  await fs.writeFile(temporaryPath, text, { encoding: 'utf8', mode: fileMode });
  await fs.rename(temporaryPath, targetPath);
  try {
    await fs.chmod(targetPath, fileMode);
  } catch {
    // Same as above: the file lives under the current user's profile.
  }
}

/** Decode one stored JSON document; shared by the base store and the P5 switch view. */
function decodeJsonDocument(text) {
  if (Buffer.isBuffer(text)) text = text.toString('utf8');
  if (typeof text !== 'string') {
    throw new SshStorageError('ssh/storage-corrupt', 'SSH storage is corrupt');
  }
  if (text.trim().length === 0) return undefined;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    // Never quote the offending text: a corrupted document may contain
    // ciphertext or other sensitive material.
    throw new SshStorageError('ssh/storage-corrupt', 'SSH storage is corrupt');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SshStorageError('ssh/storage-corrupt', 'SSH storage is corrupt');
  }
  return value;
}

/**
 * JSON document store used by the profile and host-key records. Writes are
 * serialized in one process and replaced atomically (temp file + rename), with
 * owner-only permissions where the platform supports them.
 *
 * The injected `fs` shape is intentionally small (`readFile`, `writeFile`,
 * `rename`, `mkdir`, `chmod`) so tests can use a fake file system and never
 * touch the host disk.
 */
export class JsonFileDocumentStore {
  #path;
  #fileSystem;
  #tmpIdFactory;
  #queue = Promise.resolve();

  /**
   * @param {{
   *   path: string,
   *   fs?: object,
   *   tmpIdFactory?: () => string,
   * }} options
   */
  constructor({ path, fs = DEFAULT_FILE_SYSTEM, tmpIdFactory = randomTempId } = {}) {
    this.#path = assertPath(path);
    assertFileSystem(fs);
    if (typeof tmpIdFactory !== 'function') throw new TypeError('tmpIdFactory must be a function');
    this.#fileSystem = fs;
    this.#tmpIdFactory = tmpIdFactory;
  }

  /** Absolute path of the document (not a secret). */
  get path() {
    return this.#path;
  }

  /**
   * Read and parse the document.
   *
   * @returns {Promise<object | undefined>} `undefined` when the file does not exist yet.
   */
  async read() {
    let text;
    try {
      text = await this.#fileSystem.readFile(this.#path, 'utf8');
    } catch (error) {
      if (isENOENT(error)) return undefined;
      throw new SshStorageError('ssh/storage-unavailable', 'SSH storage is unavailable');
    }
    return decodeJsonDocument(text);
  }

  /**
   * Replace the document atomically with owner-only permissions.
   *
   * @param {object} value
   * @returns {Promise<void>}
   */
  async write(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('SSH storage document must be an object');
    }
    const operation = async () => {
      let text;
      try {
        text = JSON.stringify(value);
      } catch {
        throw new SshStorageError('ssh/storage-unavailable', 'SSH storage is unavailable');
      }
      try {
        await writeFileAtomically({
          path: this.#path,
          text,
          fs: this.#fileSystem,
          tmpIdFactory: this.#tmpIdFactory,
        });
      } catch {
        throw new SshStorageError('ssh/storage-unavailable', 'SSH storage is unavailable');
      }
    };
    this.#queue = this.#queue.then(operation, operation);
    return this.#queue;
  }
}

/**
 * P5 一次性切换的读侧门闸（与 app/p5-migrator.mjs 的落盘顺序同一份契约）：
 * - 完成标记 `migration-p5.json` 在切换最后原子落盘；标记存在时生产只读新文档；
 * - 标记未落且清单仍是 `inProgress:true`（写出中被 SIGKILL / 中断）时，生产只读
 *   切换前快照 `migration-p5/pre-switch-snapshot/`，绝不把半成品当权威文档；
 *   快照缺失/损坏时保持阻断（抛错），不得回落读取半成品；
 * - 迁移期间（维护锁存在或清单 inProgress）mutable store 写入一律拒绝，避免续跑
 *   从旧源重算时覆盖迁移期间生产新增的记录；
 * - 清单已结束（失败恢复/回滚/完成）或从未迁移时，直接读原文档。
 * 标记/清单位置写在本模块是因为这里才是唯一知道 dataDir 目录结构的存储装配点。
 */
const P5_MARKER_FILE = 'migration-p5.json';
const P5_MIGRATION_DIR = 'migration-p5';
const P5_MANIFEST_FILE = 'manifest.json';
const P5_SNAPSHOT_DIR = 'pre-switch-snapshot';
const P5_SNAPSHOT_INDEX = 'snapshot-files.json';
export const P5_MAINTENANCE_LOCK_FILE = 'maintenance.lock';

/** P5 维护锁错误：迁移器/存储/回滚共用同一套跨进程锁，各自再映射成自己的对外错误。 */
export class P5MaintenanceLockError extends Error {
  constructor(reason, message, details = {}) {
    super(message);
    this.name = 'P5MaintenanceLockError';
    this.code = 'ssh/p5-lock';
    this.reason = reason;
    this.details = details;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function lockSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** P5 维护锁路径：迁移、生产写入、Host 启动、回滚共用的跨进程排他边界。 */
export function p5MaintenanceLockPath(sshDir) {
  return join(assertPath(sshDir, 'sshDir'), P5_MIGRATION_DIR, P5_MAINTENANCE_LOCK_FILE);
}

/**
 * 获取 P5 维护锁（真实文件系统 `wx` 原子创建）。
 *
 * - 活进程持锁：若其 `kind` 在 `rejectKinds` 中则立即抛 `migration-busy`；否则等待到
 *   `waitMs` 再抛 `migration-busy`（调用方据此做“等待串行化”或“拒绝写入”）；
 * - 死进程遗留锁：核对移走的确实是同一份文件后安全退役并重试；
 * - 释放只删 token 匹配的锁，并尽力清理空目录（并发重试会重新 mkdir）。
 */
export async function acquireP5MaintenanceLock({
  sshDir,
  waitMs = 10000,
  pollMs = 25,
  kind = 'migration',
  rejectKinds = [],
} = {}) {
  const lockPath = p5MaintenanceLockPath(sshDir);
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + Math.max(0, Number.isFinite(waitMs) ? waitMs : 10000);
  const rejected = new Set(Array.isArray(rejectKinds) ? rejectKinds : []);
  let sshDirExisted = true;
  try { await nodeStat(sshDir); } catch (error) { if (error?.code === 'ENOENT') sshDirExisted = false; }
  for (;;) {
    await nodeMkdir(dirname(lockPath), { recursive: true });
    try {
      await nodeWriteFile(lockPath, JSON.stringify({
        version: 1, pid: process.pid, token, startedAt: Date.now(), kind,
      }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      let released = false;
      return {
        path: lockPath,
        token,
        kind,
        async release() {
          if (released) return;
          released = true;
          try {
            const text = await nodeReadFile(lockPath, 'utf8');
            const record = JSON.parse(text);
            if (record?.token === token) {
              await nodeRm(lockPath, { force: true });
              try { await nodeRmdir(dirname(lockPath)); } catch { /* 非空或已被并发重试重建：保留目录 */ }
              if (!sshDirExisted) {
                try { await nodeRmdir(sshDir); } catch { /* 目录已有内容或已不存在：保留 */ }
              }
            }
          } catch {
            // 锁已被清理/接管：绝不误删他人的锁。
          }
        },
      };
    } catch (error) {
      if (error?.code === 'ENOENT') continue; // 空目录刚被并发释放清掉：重试 mkdir。
      if (error?.code !== 'EEXIST') {
        throw new P5MaintenanceLockError('lock-failed', `unable to acquire P5 maintenance lock: ${error?.message ?? String(error)}`, {
          file: P5_MAINTENANCE_LOCK_FILE, recordId: 'P5',
        });
      }
    }
    let raw = null;
    try {
      raw = await nodeReadFile(lockPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw new P5MaintenanceLockError('lock-failed', `unable to read P5 maintenance lock: ${error?.message ?? String(error)}`, {
        file: P5_MAINTENANCE_LOCK_FILE, recordId: 'P5',
      });
    }
    let record = null;
    try { record = JSON.parse(raw); } catch { record = null; }
    const alive = record !== null && Number.isInteger(record.pid) && isProcessAlive(record.pid);
    if (!alive) {
      // 死进程留下的维护锁：核对移走的是同一份文件后安全退役，避免误删别人刚建的新锁。
      const retired = `${lockPath}.stale-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
      try {
        await nodeRename(lockPath, retired);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw new P5MaintenanceLockError('lock-failed', `unable to retire stale P5 maintenance lock: ${error?.message ?? String(error)}`, {
          file: P5_MAINTENANCE_LOCK_FILE, recordId: 'P5',
        });
      }
      let movedRaw = null;
      try { movedRaw = await nodeReadFile(retired, 'utf8'); } catch { movedRaw = null; }
      if (movedRaw === raw) {
        await nodeRm(retired, { force: true }).catch(() => {});
        continue;
      }
      try { await nodeLink(retired, lockPath); } catch { /* 原位已被占用则保留新锁 */ }
      await nodeRm(retired, { force: true }).catch(() => {});
      continue;
    }
    const holderKind = typeof record.kind === 'string' && record.kind !== '' ? record.kind : 'migration';
    if (rejected.has(holderKind)) {
      throw new P5MaintenanceLockError('migration-busy', `P5 maintenance lock is held by ${holderKind} (pid ${record.pid})`, {
        file: P5_MAINTENANCE_LOCK_FILE, recordId: 'P5', holderKind, pid: record.pid,
      });
    }
    if (Date.now() >= deadline) {
      throw new P5MaintenanceLockError('migration-busy', `another P5 maintenance operation is running (${holderKind}, pid ${record.pid})`, {
        file: P5_MAINTENANCE_LOCK_FILE, recordId: 'P5', holderKind, pid: record.pid,
      });
    }
    await lockSleep(pollMs);
  }
}

function p5StorageError(message = 'SSH storage is unavailable') {
  return new SshStorageError('ssh/storage-unavailable', message);
}

function createP5SwitchAwareDocumentStore({ path, fs, fileName }) {
  const base = new JsonFileDocumentStore({ path, fs });
  const directory = dirname(path);
  const markerPath = join(directory, P5_MARKER_FILE);
  const manifestPath = join(directory, P5_MIGRATION_DIR, P5_MANIFEST_FILE);
  const snapshotDir = join(directory, P5_MIGRATION_DIR, P5_SNAPSHOT_DIR);

  async function readOptionalText(file) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isENOENT(error)) return null;
      throw p5StorageError();
    }
  }

  async function readSnapshotView() {
    const manifestText = await readOptionalText(manifestPath);
    if (manifestText === null) return { active: false };
    const manifest = decodeJsonDocument(manifestText);
    if (manifest === null || manifest === undefined || manifest.inProgress !== true) return { active: false };
    // inProgress 时快照是唯一权威旧视图；索引/文件缺失必须阻断，绝不回落半成品。
    const indexText = await readOptionalText(join(snapshotDir, P5_SNAPSHOT_INDEX));
    if (indexText === null) throw p5StorageError('P5 migration snapshot is unavailable');
    const index = decodeJsonDocument(indexText);
    const listed = Array.isArray(index?.files) ? index.files : null;
    if (listed === null) throw p5StorageError('P5 migration snapshot is unavailable');
    const entry = listed.find((item) => {
      const rel = typeof item?.path === 'string' && item.path !== '' ? item.path : null;
      const name = typeof item?.file === 'string' && item.file !== '' ? item.file : rel;
      return name === fileName || (rel !== null && basename(rel) === fileName);
    });
    if (entry === undefined) throw p5StorageError('P5 migration snapshot is unavailable');
    if (entry.existed !== true) return { active: true, value: undefined };
    const snapshotFile = typeof entry.snapshotFile === 'string' && entry.snapshotFile !== ''
      ? entry.snapshotFile
      : basename(typeof entry.path === 'string' && entry.path !== '' ? entry.path : fileName);
    const snapshotText = await readOptionalText(join(snapshotDir, snapshotFile));
    if (snapshotText === null) throw p5StorageError('P5 migration snapshot is unavailable');
    return { active: true, value: decodeJsonDocument(snapshotText) };
  }

  return {
    path,
    async read() {
      const markerText = await readOptionalText(markerPath);
      if (markerText === null) {
        const snapshot = await readSnapshotView();
        if (snapshot.active) return snapshot.value;
      }
      return base.read();
    },
    async write(value) {
      // 与迁移共用同一把跨进程维护锁：锁覆盖 marker/manifest 检查、队列排空与完整原子写
      // （含 temp 写入和 rename）。迁移持锁时立即拒绝；其它生产写持锁时等待串行化。
      let lock;
      try {
        lock = await acquireP5MaintenanceLock({
          sshDir: directory,
          kind: 'storage-write',
          waitMs: 10000,
          rejectKinds: ['migration', 'host-start', 'rollback'],
        });
      } catch {
        throw p5StorageError('SSH storage is read-only during P5 migration');
      }
      try {
        const markerText = await readOptionalText(markerPath);
        if (markerText === null) {
          const manifestText = await readOptionalText(manifestPath);
          if (manifestText !== null) {
            const manifest = decodeJsonDocument(manifestText);
            if (manifest?.inProgress === true) {
              throw p5StorageError('SSH storage is read-only during P5 migration');
            }
          }
        }
        return await base.write(value);
      } finally {
        await lock.release();
      }
    },
  };
}

/**
 * Host 启动/运维只读查询：P5 切换未完成（清单 inProgress 或维护锁仍在）时为 active；
 * 完成标记已落盘表示切换已提交，残留锁不再阻塞启动。
 */
export async function p5MaintenanceStatus({ sshDir, fs = DEFAULT_FILE_SYSTEM, ignoreLockToken = null } = {}) {
  const directory = assertPath(sshDir, 'sshDir');
  const markerPath = join(directory, P5_MARKER_FILE);
  const manifestPath = join(directory, P5_MIGRATION_DIR, P5_MANIFEST_FILE);
  const lockPath = join(directory, P5_MIGRATION_DIR, P5_MAINTENANCE_LOCK_FILE);
  const readOptional = async (file) => {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isENOENT(error)) return null;
      return { unavailable: true };
    }
  };
  const marker = await readOptional(markerPath);
  if (marker !== null && typeof marker === 'object' && marker.unavailable === true) {
    return { active: true, reason: 'marker-unavailable' };
  }
  if (marker !== null) return { active: false, reason: 'completed' };
  const manifestText = await readOptional(manifestPath);
  if (manifestText !== null && typeof manifestText === 'object' && manifestText.unavailable === true) {
    return { active: true, reason: 'manifest-unavailable' };
  }
  if (manifestText !== null) {
    let manifest;
    try {
      manifest = decodeJsonDocument(manifestText);
    } catch {
      return { active: true, reason: 'manifest-corrupt' };
    }
    if (manifest?.inProgress === true) return { active: true, reason: 'in-progress' };
  }
  const lockText = await readOptional(lockPath);
  if (lockText !== null && typeof lockText === 'object' && lockText.unavailable === true) {
    return { active: true, reason: 'lock-unavailable' };
  }
  if (lockText !== null) {
    if (typeof ignoreLockToken === 'string' && ignoreLockToken !== '') {
      try {
        const record = JSON.parse(lockText);
        if (record?.token === ignoreLockToken) return { active: false, reason: null };
      } catch { /* 损坏的锁按 active 处理 */ }
    }
    return { active: true, reason: 'locked' };
  }
  return { active: false, reason: null };
}

function normalizeSecretsDocument(document) {
  if (document === undefined) return { version: SECRETS_DOCUMENT_VERSION, secrets: {} };
  if (document === null || typeof document !== 'object' || Array.isArray(document)
    || document.version !== SECRETS_DOCUMENT_VERSION
    || document.secrets === null || typeof document.secrets !== 'object' || Array.isArray(document.secrets)) {
    throw new SshStorageError('ssh/storage-corrupt', 'SSH secret storage is corrupt');
  }
  const secrets = {};
  for (const [id, value] of Object.entries(document.secrets)) {
    if (typeof value !== 'string') {
      throw new SshStorageError('ssh/storage-corrupt', 'SSH secret storage is corrupt');
    }
    secrets[id] = value;
  }
  return { version: SECRETS_DOCUMENT_VERSION, secrets };
}

/**
 * File-backed secret store: the default used by the standalone host
 * credential store. Values are opaque to this store; the SSH key layer only
 * writes encrypted private key records through it.
 */
export class JsonFileSecretStore {
  #documents;
  #queue = Promise.resolve();

  /**
   * @param {{ path: string, fs?: object, tmpIdFactory?: () => string }} options
   */
  constructor({ path, fs = DEFAULT_FILE_SYSTEM, tmpIdFactory } = {}) {
    this.#documents = new JsonFileDocumentStore({ path, fs, tmpIdFactory });
  }

  /** Absolute path of the secret document (not a secret). */
  get path() {
    return this.#documents.path;
  }

  async #read() {
    return normalizeSecretsDocument(await this.#documents.read());
  }

  async #mutate(mutate) {
    const operation = async () => {
      const document = await this.#read();
      const next = mutate(document);
      await this.#documents.write(next);
      return next;
    };
    this.#queue = this.#queue.then(operation, operation);
    return this.#queue;
  }

  /**
   * Read one opaque secret value.
   *
   * @param {string} id
   * @returns {Promise<string | undefined>}
   */
  async readSecret(id) {
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('secret id must be a non-empty string');
    const document = await this.#read();
    return document.secrets[id];
  }

  /**
   * Write one opaque secret value.
   *
   * @param {string} id
   * @param {string} value
   * @returns {Promise<void>}
   */
  async writeSecret(id, value) {
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('secret id must be a non-empty string');
    if (typeof value !== 'string' || value.length === 0) throw new TypeError('secret value must be a non-empty string');
    await this.#mutate((document) => {
      document.secrets[id] = value;
      return document;
    });
  }

  /**
   * Remove one secret. Removing an absent id is a no-op.
   *
   * @param {string} id
   * @returns {Promise<boolean>} whether a value was removed.
   */
  async deleteSecret(id) {
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('secret id must be a non-empty string');
    let removed = false;
    await this.#mutate((document) => {
      if (Object.prototype.hasOwnProperty.call(document.secrets, id)) {
        delete document.secrets[id];
        removed = true;
      }
      return document;
    });
    return removed;
  }

  /**
   * List stored secret ids, sorted for deterministic callers.
   *
   * @returns {Promise<string[]>}
   */
  async listSecrets() {
    const document = await this.#read();
    return Object.keys(document.secrets).sort();
  }
}

/**
 * Resolve the SSH data directory under Skylight's own storage root
 * (`<root>/ssh`); `$DSH_HOME` is deliberately ignored and no longer decides any
 * live path. Tests pass an explicit directory instead.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   home?: string,
 * }} [options]
 * @returns {string}
 */
export function resolveSshDataDirectory({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  return join(resolveStorageRoot({ env, platform, home }), 'ssh');
}

function createSecretStore({ dir, fileSystem }) {
  return new JsonFileSecretStore({ path: join(dir, 'ssh-key-secrets.json'), fs: fileSystem });
}

/**
 * SSH 存储装配入口：组合根唯一交出 `dataDir` 的地方。
 *
 * 五个存储模块各自只认一个依赖（文档存储 / 秘密存储 / 一个文件路径），
 * 所以「传 dataDir 还是传已注入的存储」只在这里判断一次，文件名与拼路径也只
 * 出现在这里。新增一类 SSH 文档 = 在下面加一行，不是每个模块再抄一遍选择逻辑。
 *
 * @param {{
 *   dataDir?: string,
 *   fileSystem?: object,
 *   documents?: Record<string, object>,
 *   secretStore?: object,
 * }} [options]
 * @returns {{
 *   guardFile: string,
 *   profiles: object,
 *   hostKeys: object,
 *   audit: object,
 *   hostAudit: object,
 *   projects: object,
 *   secrets: object,
 * }}
 */
export function createSshStorage({
  dataDir = resolveSshDataDirectory(),
  fileSystem,
  documents = {},
  secretStore,
} = {}) {
  const dir = assertPath(dataDir, 'dataDir');
  const runtimeFs = fileSystem ?? DEFAULT_FILE_SYSTEM;
  const documentAt = (slot, fileName, { p5SwitchAware = false } = {}) => {
    if (documents[slot] !== undefined) return documents[slot];
    if (p5SwitchAware) return createP5SwitchAwareDocumentStore({ path: join(dir, fileName), fs: runtimeFs, fileName });
    return new JsonFileDocumentStore({ path: join(dir, fileName), fs: fileSystem });
  };
  return {
    // command-guard 用同步整文件读写，只需要这里解析出的那个路径。
    guardFile: join(dir, 'command-guard.json'),
    profiles: documentAt('profiles', 'ssh-profiles.json'),
    hostKeys: documentAt('hostKeys', 'ssh-host-keys.json'),
    audit: documentAt('audit', 'ssh-audit.json', { p5SwitchAware: true }),
    // 主机级审计（§6 `host-audit.json`）：与 SSH 域审计同目录、不同文件、不同槽位。
    hostAudit: documentAt('hostAudit', 'host-audit.json', { p5SwitchAware: true }),
    // 第二阶段持久烧录记录（FlashRecord）：同目录、独立文件，Host 重启后可按设备/会话查询。
    flashRecords: documentAt('flashRecords', 'flash-records.json', { p5SwitchAware: true }),
    // 第三阶段跨周期证据（DeviceTimeline）：同目录、独立文件，Host 重启后可读。
    deviceTimeline: documentAt('deviceTimeline', 'device-timeline.json', { p5SwitchAware: true }),
    projects: documentAt('projects', 'projects.json'),
    secrets: secretStore ?? createSecretStore({ dir, fileSystem }),
  };
}

export { DEFAULT_FILE_MODE };
