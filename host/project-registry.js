/**
 * Host 项目注册表：持久化的项目键 ↔ 显示名 ↔ 源文件夹映射，以及源文件夹路径解析。
 *
 * 数据落在 Skylight 存储根（生产为 `<SKYLIGHT_HOME>` 或 `%LOCALAPPDATA%\skylight`）
 * 下的 `projects.json`，与 SSH 档案同风格（0600 + 原子替换，由 `createSshStorage` 装配）。
 * 字段：`key`（会话 projectKey 引用）、`name`（显示名）、`folders`（规范化绝对路径数组）。
 *
 * 旧数据兼容：已有会话 / SSH 档案 / 终端归档 / 审计里出现过的 projectKey 由
 * `legacyKeys` 注入，`list()` 合并为 `{key, name: key, folders: []}` 展示；不把
 * `uncategorized` 当普通项目，也不改写任何旧记录。
 *
 * 路径解析（`resolveProjectInput`）是 MCP / 壳入口共用的唯一判据：
 * - 只解析绝对路径（`X:\...` / `\\server\share\...` / POSIX `/...`）；非路径按原值返回。
 * - Windows 路径按 `\` 规范化、折叠 `.` / `..`、去尾斜杠，比较大小写不敏感；POSIX 区分大小写。
 * - 优先级：① 精确命中某项目源文件夹；② 输入位于某项目源文件夹之内（取最深匹配）；
 *   ③ 某项目源文件夹位于输入路径之下（仅唯一项目时；多个项目视为歧义，保持原值）。
 *   同一档出现多个不同项目也按歧义保持原值，不猜。
 *
 * L3：只 import L0-L3。
 */

import { join } from 'node:path';
import { resolveStorageRoot } from './storage-paths.js';
import { UNCATEGORIZED_PROJECT_KEY, projectKeyProblem } from './project-scope.js';

export const PROJECT_REGISTRY_FILENAME = 'projects.json';
const DOCUMENT_VERSION = 1;
const MAX_NAME_CHARS = 40;
const MAX_FOLDER_CHARS = 4096;

/** 壳专用动作名：不是公开 41 动作，也不映射 MCP 工具。 */
export const PROJECT_ACTION_NAMES = Object.freeze({
  LIST: 'projects.list',
  CREATE: 'projects.create',
  DELETE: 'projects.delete',
  RENAME: 'projects.rename',
});

export const PROJECT_ACTION_LIST = Object.freeze(Object.values(PROJECT_ACTION_NAMES));

/** 项目注册表存储根下的持久化文件（与 ssh/ 同根）。 */
export function resolveProjectsFile({ env = process.env, platform = process.platform, home } = {}) {
  return join(resolveStorageRoot({ env, platform, home }), PROJECT_REGISTRY_FILENAME);
}

export class ProjectRegistryError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ProjectRegistryError';
    this.code = code;
    this.details = details;
  }
}

const validationError = (message, details = {}) => new ProjectRegistryError('session/validation-failed', message, details);

/** 名称：trim 后 1–40 个字符（Unicode 码点），去控制字符。 */
export function normalizeProjectName(value) {
  if (typeof value !== 'string') throw validationError('项目名称必须是非空字符串');
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(value)) throw validationError('项目名称不能包含控制字符');
  const trimmed = value.trim();
  const chars = [...trimmed];
  if (chars.length === 0) throw validationError('项目名称必须是非空字符串');
  if (chars.length > MAX_NAME_CHARS) throw validationError(`项目名称最多 ${MAX_NAME_CHARS} 个字符`);
  return trimmed;
}

/* ─────────────────────────── 路径规范化与解析 ─────────────────────────── */

const WINDOWS_DRIVE = /^([A-Za-z]):[\\/]/;
const WINDOWS_UNC = /^(?:\\\\|\/\/)([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]|$)/;

function hasControl(text) {
  return /[\u0000-\u001f\u007f]/u.test(text);
}

/**
 * 绝对路径 → 规范字符串；不是可识别的绝对路径（含相对路径/非字符串）返回 null。
 * 只做词法规范化，不访问文件系统（路径不必存在）。
 */
export function normalizeAbsoluteFolder(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_FOLDER_CHARS || hasControl(text)) return null;

  const drive = WINDOWS_DRIVE.exec(text);
  if (drive !== null) {
    const drivePrefix = `${drive[1].toUpperCase()}:`;
    const rest = text.slice(drive[0].length).replace(/\//g, '\\');
    const parts = normalizeSegments(rest.split('\\'));
    const body = parts.join('\\');
    return body === '' ? `${drivePrefix}\\` : `${drivePrefix}\\${body}`;
  }

  const unc = WINDOWS_UNC.exec(text);
  if (unc !== null) {
    const server = unc[1];
    const share = unc[2];
    if (server === '' || share === '') return null;
    const rest = text.slice(unc[0].length).replace(/\//g, '\\');
    const parts = normalizeSegments(rest.split('\\'));
    const base = `\\\\${server}\\${share}`;
    return parts.length === 0 ? `${base}\\` : `${base}\\${parts.join('\\')}`;
  }

  if (text.startsWith('/')) {
    const parts = normalizeSegments(text.split('/'));
    return parts.length === 0 ? '/' : `/${parts.join('/')}`;
  }
  return null;
}

function normalizeSegments(segments) {
  const stack = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack;
}

function targetParts(normalized) {
  const drive = WINDOWS_DRIVE.exec(`${normalized}\\`);
  if (WINDOWS_DRIVE.test(normalized)) {
    const prefix = normalized.slice(0, 2).toLowerCase();
    const rest = normalized.slice(3);
    const parts = rest === '' ? [] : rest.split('\\').map((part) => part.toLowerCase());
    return { flavor: 'windows', root: prefix, parts };
  }
  const unc = /^\\\\([^\\]+)\\([^\\]+)(?:\\|$)(.*)$/.exec(normalized);
  if (unc !== null) {
    const parts = unc[3] === '' ? [] : unc[3].split('\\').map((part) => part.toLowerCase());
    return { flavor: 'windows', root: `\\\\${unc[1].toLowerCase()}\\${unc[2].toLowerCase()}`, parts };
  }
  if (normalized.startsWith('/')) {
    const rest = normalized.slice(1);
    return { flavor: 'posix', root: '/', parts: rest === '' ? [] : rest.split('/') };
  }
  void drive;
  return null;
}

function sameTarget(left, right) {
  return left !== null && right !== null && left.flavor === right.flavor
    && left.root === right.root && left.parts.length === right.parts.length
    && left.parts.every((part, index) => part === right.parts[index]);
}

/** `child` 是否严格位于 `parent` 内部（同根、规范化后按完整路径段比较）。 */
function isStrictlyInside(child, parent) {
  if (child === null || parent === null || child.flavor !== parent.flavor || child.root !== parent.root) return false;
  if (child.parts.length <= parent.parts.length) return false;
  return parent.parts.every((part, index) => child.parts[index] === part);
}

function folderTargetsOf(projects) {
  const folders = [];
  for (const project of Array.isArray(projects) ? projects : []) {
    if (project === null || typeof project !== 'object' || typeof project.key !== 'string') continue;
    for (const folder of Array.isArray(project.folders) ? project.folders : []) {
      const normalized = normalizeAbsoluteFolder(folder);
      const target = normalized === null ? null : targetParts(normalized);
      if (target !== null) folders.push({ projectKey: project.key, target, depth: target.parts.length });
    }
  }
  return folders;
}

/** 找出集合里唯一不同的项目键；多个不同项目视为歧义返回 null。 */
function uniqueProjectKey(items) {
  const keys = [...new Set(items.map((item) => item.projectKey))];
  return keys.length === 1 ? keys[0] : null;
}

/**
 * 把工具 / RPC 的 `project` 输入解析为注册项目键。
 * 非绝对路径、未命中或歧义时原样返回输入（trim 由原来各入口自己负责）。
 */
export function resolveProjectInput(raw, projects) {
  if (typeof raw !== 'string') return raw;
  const normalized = normalizeAbsoluteFolder(raw);
  if (normalized === null) return raw;
  const input = targetParts(normalized);
  const folders = folderTargetsOf(projects);
  if (folders.length === 0) return raw;

  // ① 精确成员匹配（正常注册表内文件夹唯一；异常重复按歧义保持原值）。
  const exact = folders.filter((entry) => sameTarget(entry.target, input));
  if (exact.length > 0) {
    const key = uniqueProjectKey(exact);
    return key === null ? raw : key;
  }

  // ② 输入位于项目文件夹之内：取最深匹配；同深度多项目按歧义保持原值。
  const inside = folders.filter((entry) => isStrictlyInside(input, entry.target));
  if (inside.length > 0) {
    const maxDepth = Math.max(...inside.map((entry) => entry.depth));
    const deepest = inside.filter((entry) => entry.depth === maxDepth);
    const key = uniqueProjectKey(deepest);
    return key === null ? raw : key;
  }

  // ③ 项目文件夹位于输入路径之下：仅唯一项目时命中，多个项目拒绝歧义。
  const beneath = folders.filter((entry) => isStrictlyInside(entry.target, input));
  if (beneath.length > 0) {
    const key = uniqueProjectKey(beneath);
    return key === null ? raw : key;
  }
  return raw;
}

/* ─────────────────────────── 项目键派生 ─────────────────────────── */

const DIRECT_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function usableProjectKey(value) {
  if (projectKeyProblem(value) !== null) return false;
  return value.trim().toLowerCase() !== UNCATEGORIZED_PROJECT_KEY;
}

function slugOf(name) {
  const ascii = [...name.normalize('NFKD')]
    .filter((char) => char.codePointAt(0) < 0x80)
    .join('')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  const hasNonAscii = [...name].some((char) => char.codePointAt(0) >= 0x80);
  if (ascii === '' || ascii.toLowerCase() === UNCATEGORIZED_PROJECT_KEY || (hasNonAscii && ascii.length < 2)) {
    return 'project';
  }
  return ascii;
}

/** 名称合法（ASCII 键安全）就直接作为键；中文/空格等生成稳定 slug + 序号。 */
export function deriveProjectKey(name, existingKeys = []) {
  const normalized = normalizeProjectName(name);
  const taken = new Set([...existingKeys].map((key) => String(key).trim().toLowerCase()));
  let base = DIRECT_KEY.test(normalized) && usableProjectKey(normalized) ? normalized : slugOf(normalized);
  if (!usableProjectKey(base)) base = 'project';
  if (!taken.has(base.toLowerCase())) return base;
  for (let ordinal = 2; ordinal < 10000; ordinal += 1) {
    const candidate = `${base}-${ordinal}`;
    if (!taken.has(candidate.toLowerCase()) && usableProjectKey(candidate)) return candidate;
  }
  throw validationError('无法为项目生成唯一键');
}

/* ─────────────────────────── 持久化注册表 ─────────────────────────── */

function emptyDocument() {
  return { version: DOCUMENT_VERSION, projects: {} };
}

function normalizeStoredFolder(value) {
  const normalized = normalizeAbsoluteFolder(value);
  if (normalized === null) throw new ProjectRegistryError('host/internal', 'projects.json 含非法文件夹路径');
  return normalized;
}

function assertDocument(document) {
  if (document === undefined) return emptyDocument();
  if (document === null || typeof document !== 'object' || Array.isArray(document)
    || document.version !== DOCUMENT_VERSION
    || document.projects === null || typeof document.projects !== 'object' || Array.isArray(document.projects)) {
    throw new ProjectRegistryError('host/internal', 'projects.json 格式损坏');
  }
  const projects = {};
  for (const [key, entry] of Object.entries(document.projects)) {
    if (usableProjectKey(key) === false || entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || entry.key !== key
      || typeof entry.name !== 'string' || entry.name.trim() === ''
      || !Array.isArray(entry.folders)) {
      throw new ProjectRegistryError('host/internal', 'projects.json 格式损坏');
    }
    const folders = entry.folders.map(normalizeStoredFolder);
    projects[key] = {
      key,
      name: entry.name,
      folders,
      ...(Number.isFinite(entry.createdAt) ? { createdAt: entry.createdAt } : {}),
      ...(Number.isFinite(entry.updatedAt) ? { updatedAt: entry.updatedAt } : {}),
    };
  }
  return { version: DOCUMENT_VERSION, projects };
}

function folderKeyOf(normalized) {
  const target = targetParts(normalized);
  if (target === null) return normalized;
  return target.flavor === 'windows'
    ? `${target.root}|${target.parts.join('/')}`
    : `${target.root}${target.parts.join('/')}`;
}

function publicProject(entry) {
  return { key: entry.key, name: entry.name, folders: [...entry.folders] };
}

/**
 * 持久化项目注册表。文档写入串行化（与 SSH 档案同一套原子写）。
 */
export class ProjectRegistry {
  #documents;
  #now;
  #legacyKeys;
  #warn;
  #queue = Promise.resolve();
  #pending = 0;
  #listeners = new Set();

  onChanging(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get changing() { return this.#pending !== 0; }

  constructor({ documentStore, now = Date.now, legacyKeys = async () => [], warn = () => {} } = {}) {
    if (documentStore === null || typeof documentStore !== 'object'
      || typeof documentStore.read !== 'function' || typeof documentStore.write !== 'function') {
      throw new TypeError('ProjectRegistry requires a documentStore with read() and write()');
    }
    if (typeof now !== 'function') throw new TypeError('ProjectRegistry now must be a function');
    if (typeof legacyKeys !== 'function') throw new TypeError('ProjectRegistry legacyKeys must be a function');
    this.#documents = documentStore;
    this.#now = now;
    this.#legacyKeys = legacyKeys;
    this.#warn = typeof warn === 'function' ? warn : () => {};
  }

  async #load() {
    try {
      return assertDocument(await this.#documents.read());
    } catch (error) {
      if (error instanceof ProjectRegistryError) throw error;
      throw new ProjectRegistryError('host/internal', '项目注册表存储不可用');
    }
  }

  async #write(document) {
    try {
      await this.#documents.write(document);
    } catch {
      throw new ProjectRegistryError('host/internal', '项目注册表写入失败');
    }
  }

  #enqueue(operation) {
    this.#pending++;
    const next = this.#queue.then(operation, operation).finally(() => { this.#pending--; });
    this.#queue = next.catch(() => {});
    for (const listener of [...this.#listeners]) {
      try { listener(); } catch { /* Keep other subscribers and queued writes live. */ }
    }
    return next;
  }

  /** 旧会话 / SSH 记录里出现过的 projectKey（去重、排除 uncategorized 与非法键）。 */
  async #legacySet() {
    let raw = [];
    try {
      raw = await this.#legacyKeys();
    } catch (error) {
      this.#warn(`[projects] 读取旧项目键失败：${error?.message ?? error}`);
      return [];
    }
    const keys = [];
    for (const key of Array.isArray(raw) ? raw : []) {
      if (typeof key !== 'string') continue;
      const trimmed = key.trim();
      if (trimmed === '' || trimmed.toLowerCase() === UNCATEGORIZED_PROJECT_KEY || !usableProjectKey(trimmed)) continue;
      if (!keys.includes(trimmed)) keys.push(trimmed);
    }
    return keys;
  }

  async #allKnownKeys(document) {
    const existing = new Set(Object.keys(document.projects));
    for (const key of await this.#legacySet()) existing.add(key);
    return existing;
  }

  /** 持久项目 + 旧数据合并项目（只读）；旧项目 `folders: []`、`legacy: true`。 */
  async list() {
    const document = await this.#load();
    const merged = Object.values(document.projects).map(publicProject);
    const persisted = new Set(Object.keys(document.projects));
    for (const key of await this.#legacySet()) {
      if (!persisted.has(key)) merged.push({ key, name: key, folders: [], legacy: true });
    }
    return merged;
  }

  async #create(input) {
    const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const name = normalizeProjectName(source.name);
    if (!Array.isArray(source.folders) || source.folders.length === 0) {
      throw validationError('至少需要一个源文件夹');
    }
    if (source.folders.length > 32) throw validationError('源文件夹最多 32 个');
    const document = await this.#load();
    const legacyKeys = await this.#legacySet();
    const nameKey = name.toLowerCase();
    for (const entry of Object.values(document.projects)) {
      if (entry.name.trim().toLowerCase() === nameKey) throw validationError(`项目名称已存在：${entry.name}`);
    }
    for (const legacy of legacyKeys) {
      if (legacy.toLowerCase() === nameKey) throw validationError(`项目名称已存在：${legacy}`);
    }
    const folders = [];
    const seenLocal = new Set();
    const seenGlobal = new Map();
    for (const entry of Object.values(document.projects)) {
      for (const folder of entry.folders) seenGlobal.set(folderKeyOf(folder), entry.key);
    }
    for (const raw of source.folders) {
      const normalized = normalizeAbsoluteFolder(raw);
      if (normalized === null) throw validationError('源文件夹必须是绝对路径');
      const key = folderKeyOf(normalized);
      if (seenLocal.has(key)) throw validationError(`源文件夹重复：${normalized}`);
      if (seenGlobal.has(key)) throw validationError(`源文件夹已属于项目 ${seenGlobal.get(key)}：${normalized}`);
      seenLocal.add(key);
      folders.push(normalized);
    }
    const existingKeys = await this.#allKnownKeys(document);
    const projectKey = deriveProjectKey(name, existingKeys);
    const now = this.#now();
    const entry = { key: projectKey, name, folders, createdAt: now, updatedAt: now };
    document.projects[projectKey] = entry;
    await this.#write(document);
    return publicProject(entry);
  }

  async create(input) {
    return this.#enqueue(() => this.#create(input));
  }

  async #delete(key) {
    if (typeof key !== 'string' || key.trim() === '') throw validationError('项目键必须是非空字符串');
    const trimmed = key.trim();
    const document = await this.#load();
    if (!Object.hasOwn(document.projects, trimmed)) throw validationError(`项目不存在：${trimmed}`);
    delete document.projects[trimmed];
    await this.#write(document);
    return true;
  }

  async delete(key) {
    return this.#enqueue(() => this.#delete(key));
  }

  async #rename(input) {
    const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {};
    if (typeof source.key !== 'string' || source.key.trim() === '') {
      throw validationError('项目键必须是非空字符串');
    }
    const key = source.key.trim();
    const name = normalizeProjectName(source.name);
    const document = await this.#load();
    if (!Object.hasOwn(document.projects, key)) {
      const legacy = (await this.#legacySet()).includes(key);
      if (legacy) {
        throw validationError(`旧项目不支持重命名：${key}`, { cause: 'legacy-project' });
      }
      throw new ProjectRegistryError('session/not-found', `项目不存在：${key}`);
    }
    const nameKey = name.toLowerCase();
    for (const entry of Object.values(document.projects)) {
      if (entry.key === key) continue;
      if (entry.name.trim().toLowerCase() === nameKey) {
        throw validationError(`项目名称已存在：${entry.name}`, { cause: 'name-taken' });
      }
    }
    for (const legacy of await this.#legacySet()) {
      if (legacy === key) continue;
      if (legacy.toLowerCase() === nameKey) {
        throw validationError(`项目名称已存在：${legacy}`, { cause: 'name-taken' });
      }
    }
    const entry = document.projects[key];
    entry.name = name;
    entry.updatedAt = this.#now();
    await this.#write(document);
    return publicProject(entry);
  }

  async rename(input) {
    return this.#enqueue(() => this.#rename(input));
  }

  /** Host 入口的路径解析：仅注册项目的 folders 参与（旧合并项没有文件夹）。 */
  async resolveProjectInput(raw) {
    if (typeof raw !== 'string') return raw;
    const document = await this.#load();
    return resolveProjectInput(raw, Object.values(document.projects));
  }
}

/** 生产装配用：存储根下 `projects.json`，文件权限 0600（文档存储默认）。 */
export function createProjectRegistry({ documentStore, now, legacyKeys, warn } = {}) {
  return new ProjectRegistry({
    documentStore,
    now,
    legacyKeys,
    warn,
  });
}
