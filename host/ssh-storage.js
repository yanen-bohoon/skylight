import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveStorageRoot } from './storage-paths.js';
import {
  chmod as nodeChmod,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  rename as nodeRename,
  writeFile as nodeWriteFile,
} from 'node:fs/promises';

/**
 * Storage primitives shared by the SSH key/profile/host-key deep modules, plus
 * the single assembly entry (`createSshStorage`) the composition root calls.
 *
 * The SSH key layer never writes a private key in clear text. Concrete stores
 * only see opaque serialized strings: the key layer encrypts private key
 * material before handing a value to a store, and validates the shape again on
 * read. A host may substitute the DSH credential store, a file-backed store, or
 * a test double without changing the key/profile/host-key modules.
 */

const DEFAULT_FILE_MODE = 0o600;
const SECRETS_DOCUMENT_VERSION = 1;
/** 凭据记录在 DSH 凭据服务里的命名空间（`<scope>/<id>`）。 */
const DEFAULT_SECRET_SCOPE = 'io-workbench';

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
 * File-backed secret store: the fallback used when the host has no DSH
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
 * Adapter from the DSH credential service's record API to the opaque
 * `SshKeyStore` secret interface.
 *
 * DSH credential records are durable per-plugin values; the SSH key records are
 * stored as `grant` payloads under `<scope>/<id>`. The payload holds only the
 * opaque serialized value produced by `SshKeyStore` (encrypted for private
 * keys), so the credential file never contains a readable private key.
 *
 * It lives here rather than in `ssh-key-store.js` because choosing between the
 * credential store and the file fallback is what `createSshStorage` does.
 */
export class DshCredentialSecretStore {
  #credentials;
  #scope;

  /**
   * @param {{ readRecord: Function, modifyRecord: Function, deleteRecord: Function, listRecords: Function }} credentials
   * @param {{ scope?: string }} [options]
   */
  constructor(credentials, { scope = DEFAULT_SECRET_SCOPE } = {}) {
    if (credentials === null || typeof credentials !== 'object') {
      throw new TypeError('DshCredentialSecretStore requires a credentials service');
    }
    for (const method of ['readRecord', 'modifyRecord', 'deleteRecord', 'listRecords']) {
      if (typeof credentials[method] !== 'function') {
        throw new TypeError(`DshCredentialSecretStore requires credentials.${method}()`);
      }
    }
    if (typeof scope !== 'string' || !/^[a-z][a-z0-9-]*$/u.test(scope)) {
      throw new TypeError('DshCredentialSecretStore scope must be a lowercase identifier');
    }
    this.#credentials = credentials;
    this.#scope = scope;
  }

  #keyFor(id) {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/u.test(id)) {
      throw new TypeError('SSH secret id must be a lowercase identifier');
    }
    return `${this.#scope}/${id}`;
  }

  async readSecret(id) {
    const key = this.#keyFor(id);
    let record;
    try {
      record = await this.#credentials.readRecord(key);
    } catch {
      throw new SshStorageError('ssh/storage-unavailable', 'SSH credential storage is unavailable');
    }
    if (record === undefined) return undefined;
    if (record === null || typeof record !== 'object' || record.kind !== 'grant'
      || record.payload === null || typeof record.payload !== 'object'
      || typeof record.payload.value !== 'string') {
      throw new SshStorageError('ssh/storage-corrupt', 'SSH credential record is corrupt');
    }
    return record.payload.value;
  }

  async writeSecret(id, value) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError('SSH secret value must be a non-empty string');
    }
    const key = this.#keyFor(id);
    try {
      await this.#credentials.modifyRecord(key, async () => ({
        kind: 'grant',
        payload: { format: 'io-workbench-ssh-secret-v1', value },
      }));
    } catch {
      throw new SshStorageError('ssh/storage-unavailable', 'SSH credential storage is unavailable');
    }
  }

  async deleteSecret(id) {
    const key = this.#keyFor(id);
    try {
      await this.#credentials.deleteRecord(key);
    } catch {
      throw new SshStorageError('ssh/storage-unavailable', 'SSH credential storage is unavailable');
    }
  }

  async listSecrets() {
    let records;
    try {
      records = await this.#credentials.listRecords();
    } catch {
      throw new SshStorageError('ssh/storage-unavailable', 'SSH credential storage is unavailable');
    }
    if (!Array.isArray(records)) {
      throw new SshStorageError('ssh/storage-corrupt', 'SSH credential records are corrupt');
    }
    const prefix = `${this.#scope}/`;
    const ids = [];
    for (const entry of records) {
      if (entry === null || typeof entry !== 'object' || typeof entry.key !== 'string') continue;
      if (entry.key.startsWith(prefix)) ids.push(entry.key.slice(prefix.length));
    }
    return ids.sort();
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

function createSecretStore({ dir, fileSystem, credentials, scope }) {
  if (credentials !== null && typeof credentials === 'object') {
    try {
      return new DshCredentialSecretStore(credentials, { scope });
    } catch {
      // 凭据服务形状不对时退回受限文件：与改动前组合根里的二次选择同义，
      // 只是把它从调用方搬到了这里，免得每个入口各写一遍。
    }
  }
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
 *   credentials?: object | null,
 *   scope?: string,
 * }} [options]
 * @returns {{
 *   guardFile: string,
 *   profiles: object,
 *   hostKeys: object,
 *   audit: object,
 *   hostAudit: object,
 *   archives: object,
 *   projects: object,
 *   secrets: object,
 * }}
 */
export function createSshStorage({
  dataDir = resolveSshDataDirectory(),
  fileSystem,
  documents = {},
  secretStore,
  credentials = null,
  scope = DEFAULT_SECRET_SCOPE,
} = {}) {
  const dir = assertPath(dataDir, 'dataDir');
  const documentAt = (slot, fileName) => (
    documents[slot] ?? new JsonFileDocumentStore({ path: join(dir, fileName), fs: fileSystem })
  );
  return {
    // command-guard 用同步整文件读写，只需要这里解析出的那个路径。
    guardFile: join(dir, 'command-guard.json'),
    profiles: documentAt('profiles', 'ssh-profiles.json'),
    hostKeys: documentAt('hostKeys', 'ssh-host-keys.json'),
    audit: documentAt('audit', 'ssh-audit.json'),
    // 主机级审计（§6 `host-audit.json`）：与 SSH 域审计同目录、不同文件、不同槽位。
    hostAudit: documentAt('hostAudit', 'host-audit.json'),
    // 第二阶段持久烧录记录（FlashRecord）：同目录、独立文件，Host 重启后可按设备/会话查询。
    flashRecords: documentAt('flashRecords', 'flash-records.json'),
    // 第三阶段跨周期证据（DeviceTimeline）：同目录、独立文件，Host 重启后可读。
    deviceTimeline: documentAt('deviceTimeline', 'device-timeline.json'),
    archives: documentAt('archives', 'terminal-archives.json'),
    projects: documentAt('projects', 'projects.json'),
    secrets: secretStore ?? createSecretStore({ dir, fileSystem, credentials, scope }),
  };
}

export { DEFAULT_FILE_MODE };
