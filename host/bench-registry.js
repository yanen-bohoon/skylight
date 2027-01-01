/**
 * 明窗目标板卡发现与四通道统一闭环 P2：事务式 bench 注册表存储（B8）。
 *
 * 范围与边界
 * - 只负责 `benches.json` 一个文档的持久化与事务；不接入 MCP、动作面、设备适配器、
 *   原生模块或 Rune，也不公开任何工具。
 * - 文档的精确路径必须由组合根显式传入（`path` 是完整文件路径）；模块不拼接根目录、
 *   不读取环境变量/用户目录、不提供隐式默认路径，也不负责 `device-claims.json` 或
 *   `createSshStorage` 的 `<root>/ssh` 目录。
 * - 消费方只注入依赖：`path`、可替换 `fs`、`platform`、`now`、`tmpIdFactory`、`serialize`。
 *
 * 持久模型（封闭 schema，未知/派生/运行时字段一律拒绝）
 * ```
 * {
 *   version: 1,                    // BENCH_STATE_VERSION
 *   revision: <non-negative int>,  // 文档修订号，项目生命周期事务与可选读前置条件使用
 *   projects: {
 *     [projectKey]: {
 *       [benchId]: <P1 BenchRecord> // 字段/绑定由 P1 契约校验（bindingRevision = 记录修订号）
 *     }
 *   }
 * }
 * ```
 * 文档里不可能出现 `online`、`liveState`、COM 端口、路径、`locator`、`generation`、
 * `ownershipKey` 等运行时/派生字段；预扫描会按字段名归类拒绝，P1 校验器再拒绝其余未知字段。
 * 任何对象键重复（含 `\uXXXX` 转义后的重复）由本模块的严格 JSON 解析器拒绝，不依赖
 * `JSON.parse` 的静默覆盖语义，也不会截断/自动修复损坏文件。
 *
 * 损坏 fail-closed
 * - 仅 `readFile` 报 `ENOENT` 才表示“首次空状态”（内存空文档，不立即落盘）。
 * - 文件存在但为空/纯空白、非 JSON、重复键、未知版本、schema 违反、未知/派生/运行时字段，
 *   全部返回稳定结构化失败（`{ ok: false, code, reason, message, details }`），禁止当作空文档、
 *   自动修复或覆盖写；后续写入事务同样先读取并校验，损坏时拒绝写入。
 *
 * 单队列事务与 revision
 * - 所有公开读/写都进入同一个串行事务队列。每个事务都在队列内重新读取磁盘文本、严格解析、
 *   校验、比较 revision、检查冲突、构造私有副本、原子写入；只有写入成功后才把结果返回给调用方。
 *   本模块不保留跨事务的权威内存副本，因此失败事务不可能留下“内存已变、磁盘未变”的状态；
 *   同实例/冷启动读取都只能看到完整的旧版或完整的新版。
 * - bench 写事务（`put` / `updateBench` / `removeBench`）的 `expectedRevision` 比较对象是该 bench
 *   记录的 `bindingRevision`（新建记录从 0 开始；更新/删除必须与当前 `bindingRevision` 相等，
 *   更新后的 `bindingRevision` 必须等于 `nextRevision(actual)`）。同一 bench 的并发 CAS 只会有
 *   一方成功，另一方得到 `bench/revision-conflict`。
 * - 项目生命周期事务（`deleteProject` / `restoreProject` / `pruneOrphanProjects`）的
 *   `expectedRevision` 比较对象是文档顶层 `revision`（每次成功提交递增）。读方法可选
 *   `expectedRevision` 也按文档 `revision` 做 `compareOptionalRevision` 检查。
 *
 * 原子可见 vs 抗掉电持久性（不夸大）
 * - 所有平台承诺“原子可见”：临时文件写完后用 rename 覆盖目标，读者只能看到完整旧文档或完整新文档。
 * - POSIX：写入临时文件后先 `chmod 0600`、`fsync` 文件，再 rename，最后 `fsync` 父目录；任何步骤
 *   失败都回滚（目标旧内容保留，或对首次创建删除新目标），成功提交在支持目录 fsync 的本地文件系统上
 *   具备文件+目录持久性。目录 fsync 失败的极端情况见 `#writeDocument` 的回滚约定。
 * - Windows：Node 的 `mode`/`chmod` 不设置 Windows ACL；本模块不调用 `chmod`，文档继承父目录 ACL。
 *   同用户进程、管理员/备份操作员等能读父目录的主体都能读该文件；文档按 P1 契约不含私钥/口令
 *   （SSH 绑定只存 `credref:v1:` 引用），部署时必须把文件放在用户专属 ACL 的目录下。Windows 上
 *   只对临时文件执行 `fsync`，Node 无法可移植地 fsync 目录，因此不承诺 Windows 掉电持久性。
 *
 * 项目生命周期（确定结果）
 * - `deleteProject` 默认拒绝删除仍有 bench 的项目（`bench-registry/project-not-empty`），不产生任何写入；
 *   传 `releaseBenches: true` 时在**同一个事务**里删除项目桶并解除全部 bench/设备占用，返回被释放的
 *   bench 记录（可用于归档/`restoreProject`）。不存在/空项目删除为幂等结果，不递增 revision。
 * - `restoreProject` 原子恢复归档记录：只允许恢复到不存在或空的项目桶；逐条复核 schema、benchId
 *   派生、项目作用域、target 唯一与全局 stableDeviceId 唯一；任何冲突整笔失败、不落盘；旧项目键
 *   恢复不会复活已被释放/被其它项目重新占用的设备。
 * - `pruneOrphanProjects` 按调用方给出的已知项目键集合清理孤立项目键（例如项目注册表里已删但
 *   benches.json 仍有桶的键），在同一事务中释放这些桶及其全部 bench，确保不存在没有入口清理的
 *   永久全局占用。模块自身每次移除最后一条 bench 时会剪掉空项目桶；手工编辑产生的空项目桶视为
 *   惰性孤立键（不占设备），可被 `deleteProject` 或 `pruneOrphanProjects` 清理，读取不会静默改写它。
 * - 项目键严格按字符串逐字比较、大小写敏感（与 project-scope 一致），不随文件系统大小写折叠；
 *   文件路径按传入值原样使用，不改变大小写，也不假设磁盘大小写语义。
 */

import { Buffer } from 'node:buffer';
import {
  chmod as nodeChmod,
  mkdir as nodeMkdir,
  open as nodeOpen,
  readFile as nodeReadFile,
  rename as nodeRename,
  unlink as nodeUnlink,
  writeFile as nodeWriteFile,
} from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  BENCH_ERROR_CODES,
  BENCH_ID_PATTERN,
  BENCH_RECORD_FIELDS,
  BENCH_RECORD_OPTIONAL_FIELDS,
  BENCH_STATE_VERSION,
  BINDING_FIELDS,
  benchFailure,
  benchProjectKeyFailure,
  checkDuplicateTarget,
  compareExpectedRevision,
  compareOptionalRevision,
  nextRevision,
  snapshotArrayData,
  validateBenchRecord,
  validatePersistedBenchRecord,
  verifyBenchId,
} from './bench-contract.js';

export const BENCH_REGISTRY_FILENAME = 'benches.json';
export const BENCH_REGISTRY_VERSION = BENCH_STATE_VERSION;
export const BENCH_REGISTRY_FILE_MODE = 0o600;
export const BENCH_REGISTRY_DOCUMENT_FIELDS = Object.freeze(['version', 'revision', 'projects']);
export const BENCH_REGISTRY_MAX_JSON_DEPTH = 128;
export const BENCH_REGISTRY_MAX_RESTORE_BENCHES = 4096;

export const BENCH_REGISTRY_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'bench-registry/invalid-argument',
  INVALID_OPTIONS: 'bench-registry/invalid-options',
  STORAGE_UNAVAILABLE: 'bench-registry/storage-unavailable',
  DOCUMENT_EMPTY: 'bench-registry/document-empty',
  INVALID_JSON: 'bench-registry/invalid-json',
  DUPLICATE_KEY: 'bench-registry/duplicate-key',
  UNSUPPORTED_VERSION: 'bench-registry/unsupported-version',
  INVALID_SCHEMA: 'bench-registry/invalid-schema',
  UNKNOWN_FIELD: 'bench-registry/unknown-field',
  RUNTIME_FIELD: 'bench-registry/runtime-field',
  DERIVED_FIELD: 'bench-registry/derived-field',
  WRITE_FAILED: 'bench-registry/write-failed',
  BENCH_NOT_FOUND: 'bench-registry/bench-not-found',
  PROJECT_NOT_EMPTY: 'bench-registry/project-not-empty',
  MUTATION_FAILED: 'bench-registry/mutation-failed',
});

export const BENCH_REGISTRY_ERROR_VALUES = Object.freeze(Object.values(BENCH_REGISTRY_ERROR_CODES));

/**
 * 可被消费者/测试直接读取的安全与持久性契约（不夸大承诺）。
 * POSIX：文件模式 0600 + 文件/目录 fsync。Windows：不设置 per-file ACL，继承父目录 ACL；
 * 只 fsync 文件，不保证目录项掉电持久性。永久全局占用由项目生命周期事务显式释放。
 */
export const BENCH_REGISTRY_SECURITY_CONTRACT = Object.freeze({
  posixFileMode: BENCH_REGISTRY_FILE_MODE,
  posixFsyncFile: true,
  posixFsyncDirectory: true,
  windowsFsyncFile: true,
  windowsFsyncDirectory: false,
  windowsAcl: 'inherited-from-parent-directory',
  windowsPerFileAcl: false,
  windowsSameUserReadable: true,
  powerLossDurability: 'posix-file-and-directory-fsync; windows-file-only-no-directory-guarantee',
  persistedSecretFields: 'forbidden-by-P1-contract',
});

const DOCUMENT_FIELD_SET = new Set(BENCH_REGISTRY_DOCUMENT_FIELDS);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 运行时字段名（归一化：小写、去掉 `-`/`_`）。只有持久模型之外的运行时/展示状态。 */
const RUNTIME_FIELD_NAMES = new Set([
  'online', 'offline', 'livestate', 'status', 'state', 'reachability', 'connected', 'reachable',
  'com', 'comport', 'comportname', 'compath', 'serialport', 'portpath', 'devicepath', 'port', 'path',
  'locator', 'generation', 'channelgeneration', 'sessiongeneration', 'runtime', 'channels', 'cards',
  'health', 'lastseen', 'lastseenat', 'connectedat', 'verifiedcapabilities', 'availableactions',
  'preconditions',
]);

/** 派生字段名（归一化同上）：所有权键、等价组、计数、通道卡片等只在内存/视图层存在的值。 */
const DERIVED_FIELD_NAMES = new Set([
  'ownershipkey', 'equivalencekeys', 'canonicalownershipkey', 'canonicalkey', 'benchcount',
  'projectcount', 'channelcards', 'rtt', 'derivedrtt', 'inventory', 'discovery', 'snapshot',
  'card', 'channelview',
]);

/* ─────────────────────────── 基础守卫与失败对象 ─────────────────────────── */

const isPlainRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
};

/** 只读取普通对象的自有可枚举数据属性；访问器/符号键/不可枚举属性一律视为不可读（不执行 getter）。 */
function ownDataEntries(value) {
  if (!isPlainRecord(value)) return null;
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) return null;
    const names = Object.getOwnPropertyNames(value);
    const entries = [];
    for (const key of names) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) return null;
      entries.push([key, descriptor.value]);
    }
    return entries;
  } catch {
    return null;
  }
}

function defineDataProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const compareStrings = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

function safeLabel(value, max = 128) {
  try {
    if (typeof value !== 'string') return '[unprintable]';
    return value.length > max ? value.slice(0, max) : value;
  } catch {
    return '[unprintable]';
  }
}

function safePath(value) {
  return typeof value === 'string' && value.length > 0 ? safeLabel(value, 256) : '$';
}

function errorCodeOf(error) {
  try {
    return typeof error?.code === 'string' ? safeLabel(error.code, 64) : 'unknown';
  } catch {
    return 'unknown';
  }
}

function isEnoent(error) {
  try {
    return error !== null && typeof error === 'object' && error.code === 'ENOENT';
  } catch {
    return false;
  }
}

/** 稳定结构化失败对象；details 只保留 JSON 安全的有界纯数据。 */
function registryFailure(code, message, details = {}, reason = undefined) {
  const normalizedCode = BENCH_REGISTRY_ERROR_VALUES.includes(code)
    ? code
    : BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT;
  const resolvedReason = typeof reason === 'string' && reason.length > 0 ? safeLabel(reason, 128) : null;
  const safeDetails = {};
  const entries = ownDataEntries(details);
  if (entries !== null) {
    for (const [key, value] of entries) {
      if (value === undefined || value === null) {
        if (value === null) safeDetails[key] = null;
        continue;
      }
      if (typeof value === 'boolean' || typeof value === 'number') {
        if (typeof value !== 'number' || Number.isFinite(value)) safeDetails[key] = value;
        continue;
      }
      if (typeof value === 'string') {
        safeDetails[key] = safeLabel(value, 512);
        continue;
      }
      if (Array.isArray(value)) {
        const items = [];
        for (let index = 0; index < Math.min(value.length, 64); index += 1) {
          const item = value[index];
          if (typeof item === 'string') items.push(safeLabel(item, 256));
          else if (typeof item === 'boolean' || item === null) items.push(item);
          else if (typeof item === 'number' && Number.isFinite(item)) items.push(item);
        }
        safeDetails[key] = Object.freeze(items);
      }
    }
  }
  if (resolvedReason !== null) safeDetails.reason = resolvedReason;
  const result = {
    ok: false,
    code: normalizedCode,
    ...(resolvedReason === null ? {} : { reason: resolvedReason }),
    message: typeof message === 'string' && message.length > 0 ? safeLabel(message, 512) : 'bench registry failure',
    details: Object.freeze(safeDetails),
  };
  return Object.freeze(result);
}

export function isBenchRegistryFailure(value) {
  try {
    return value !== null && typeof value === 'object' && value.ok === false
      && BENCH_REGISTRY_ERROR_VALUES.includes(value.code);
  } catch {
    return false;
  }
}

/* ─────────────────────────── 深拷贝/冻结 ─────────────────────────── */

function clonePlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    const length = lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : 0;
    const out = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      out.push(descriptor !== undefined && 'value' in descriptor ? clonePlain(descriptor.value) : undefined);
    }
    return out;
  }
  const entries = ownDataEntries(value);
  if (entries === null) return null;
  const out = {};
  for (const [key, child] of entries) defineDataProperty(out, key, clonePlain(child));
  return out;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor !== undefined && 'value' in descriptor) deepFreeze(descriptor.value, seen);
    }
  } else {
    for (const [key, child] of ownDataEntries(value) ?? []) deepFreeze(child, seen);
  }
  try {
    Object.freeze(value);
  } catch {
    // ignore
  }
  return value;
}

function freezeClone(value) {
  return deepFreeze(clonePlain(value));
}

function emptyDocument() {
  return { version: BENCH_REGISTRY_VERSION, revision: 0, projects: {} };
}

/* ─────────────────────────── 严格 JSON 解析（重复键检测） ─────────────────────────── */

class JsonSyntaxError {
  constructor(failure) {
    this.failure = failure;
  }
}

/**
 * 严格 JSON 解析器：拒绝重复键（按解码后的键比较，`"\u0076ersion"` 与 `"version"` 冲突）、
 * 拒绝注释/尾逗号/控制字符/尾随内容，返回与 JSON.parse 等价的纯数据（对象使用自有数据属性，
 * 不触发 `__proto__` 原型改写）。失败返回稳定结构化失败，不抛原生异常。
 */
function parseJsonStrict(text) {
  let index = 0;
  const length = text.length;

  const fail = (reason, currentPath = path, extra = {}) => {
    throw new JsonSyntaxError(registryFailure(
      BENCH_REGISTRY_ERROR_CODES.INVALID_JSON,
      'benches.json is not valid JSON',
      { path: safePath(currentPath), ...extra },
      reason,
    ));
  };

  const duplicate = (parentPath, key) => {
    throw new JsonSyntaxError(registryFailure(
      BENCH_REGISTRY_ERROR_CODES.DUPLICATE_KEY,
      'benches.json contains a duplicate object key',
      { path: safePath(parentPath), field: safeLabel(key, 128) },
      'duplicate-key',
    ));
  };

  const skipWhitespace = () => {
    while (index < length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };

  const parseString = () => {
    if (text[index] !== '"') fail('expected-string');
    index += 1;
    let out = '';
    while (index < length) {
      const char = text[index];
      if (char === '"') {
        index += 1;
        return out;
      }
      if (char === '\\') {
        index += 1;
        if (index >= length) fail('unterminated-string');
        const escape = text[index];
        if (escape === '"' || escape === '\\' || escape === '/') {
          out += escape;
          index += 1;
          continue;
        }
        if (escape === 'b') { out += '\b'; index += 1; continue; }
        if (escape === 'f') { out += '\f'; index += 1; continue; }
        if (escape === 'n') { out += '\n'; index += 1; continue; }
        if (escape === 'r') { out += '\r'; index += 1; continue; }
        if (escape === 't') { out += '\t'; index += 1; continue; }
        if (escape === 'u') {
          const hex = text.slice(index + 1, index + 5);
          if (!/^[0-9a-fA-F]{4}$/u.test(hex)) fail('invalid-unicode-escape');
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += 5;
          continue;
        }
        fail('invalid-escape');
      }
      const code = text.charCodeAt(index);
      if (code < 0x20) fail('unescaped-control-character');
      out += char;
      index += 1;
    }
    fail('unterminated-string');
  };

  const parseNumber = () => {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u.exec(text.slice(index));
    if (match === null) fail('invalid-number');
    index += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) fail('number-out-of-range');
    return value;
  };

  const parseValue = (depth, currentPath) => {
    if (depth > BENCH_REGISTRY_MAX_JSON_DEPTH) fail('max-depth', currentPath);
    skipWhitespace();
    if (index >= length) fail('unexpected-end', currentPath);
    const char = text[index];
    if (char === '{') return parseObject(depth, currentPath);
    if (char === '[') return parseArray(depth, currentPath);
    if (char === '"') return parseString();
    if (char === '-' || (char >= '0' && char <= '9')) return parseNumber();
    if (text.startsWith('true', index)) { index += 4; return true; }
    if (text.startsWith('false', index)) { index += 5; return false; }
    if (text.startsWith('null', index)) { index += 4; return null; }
    fail('unexpected-token', currentPath);
  };

  const parseObject = (depth, parentPath) => {
    index += 1;
    skipWhitespace();
    const out = {};
    if (text[index] === '}') {
      index += 1;
      return out;
    }
    const seen = new Set();
    for (;;) {
      skipWhitespace();
      if (text[index] !== '"') fail('expected-object-key', parentPath);
      const key = parseString();
      if (seen.has(key)) duplicate(parentPath, key);
      seen.add(key);
      skipWhitespace();
      if (text[index] !== ':') fail('expected-colon', parentPath);
      index += 1;
      const childPath = parentPath === '' ? key : `${parentPath}.${key}`;
      const value = parseValue(depth + 1, childPath);
      defineDataProperty(out, key, value);
      skipWhitespace();
      if (index >= length) fail('unexpected-end', parentPath);
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === '}') {
        index += 1;
        return out;
      }
      fail('expected-comma-or-brace', parentPath);
    }
  };

  const parseArray = (depth, parentPath) => {
    index += 1;
    skipWhitespace();
    const out = [];
    if (text[index] === ']') {
      index += 1;
      return out;
    }
    let arrayIndex = 0;
    for (;;) {
      const value = parseValue(depth + 1, `${parentPath}[${arrayIndex}]`);
      out.push(value);
      arrayIndex += 1;
      skipWhitespace();
      if (index >= length) fail('unexpected-end', parentPath);
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === ']') {
        index += 1;
        return out;
      }
      fail('expected-comma-or-bracket', parentPath);
    }
  };

  try {
    const value = parseValue(0, '');
    skipWhitespace();
    if (index !== length) fail('trailing-content', '');
    return { ok: true, value };
  } catch (error) {
    if (error instanceof JsonSyntaxError) return { ok: false, failure: error.failure };
    return { ok: false, failure: registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'benches.json is not valid JSON', {}, 'invalid-json') };
  }
}

/* ─────────────────────────── 持久模型校验 ─────────────────────────── */

/** 递归扫描运行时/派生/保留字段（不执行 getter、带环检测）。 */
function scanForbiddenFields(value, currentPath, seen) {
  if (value === null || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      const length = lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : 0;
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined) continue;
        if (!('value' in descriptor)) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
            'persisted document contains an unreadable entry',
            { path: safePath(`${currentPath}[${index}]`) },
            'unreadable-value',
          );
        }
        const failure = scanForbiddenFields(descriptor.value, `${currentPath}[${index}]`, seen);
        if (failure !== null) return failure;
      }
      return null;
    }
    const entries = ownDataEntries(value);
    if (entries === null) {
      return registryFailure(
        BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
        'persisted document contains a non-plain or unreadable object',
        { path: safePath(currentPath) },
        'unreadable-object',
      );
    }
    for (const [key, child] of entries) {
      const childPath = currentPath === '' ? key : `${currentPath}.${key}`;
      if (RESERVED_KEYS.has(key)) {
        return registryFailure(
          BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
          'persisted document contains a reserved object key',
          { path: safePath(childPath), field: safeLabel(key, 128) },
          'reserved-key',
        );
      }
      const normalized = key.toLowerCase().replace(/[-_]/gu, '');
      if (RUNTIME_FIELD_NAMES.has(normalized)) {
        return registryFailure(
          BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD,
          `persisted document must not contain runtime field ${safeLabel(key, 64)}`,
          { path: safePath(childPath), field: safeLabel(key, 128) },
          'runtime-field',
        );
      }
      if (DERIVED_FIELD_NAMES.has(normalized)) {
        return registryFailure(
          BENCH_REGISTRY_ERROR_CODES.DERIVED_FIELD,
          `persisted document must not contain derived field ${safeLabel(key, 64)}`,
          { path: safePath(childPath), field: safeLabel(key, 128) },
          'derived-field',
        );
      }
      const failure = scanForbiddenFields(child, childPath, seen);
      if (failure !== null) return failure;
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

/**
 * 校验并规范化持久文档（内部可变映射 + P1 冻结记录）。
 * 返回 `{ ok: true, document }` 或 `{ ok: false, failure }`。
 */
function normalizeBenchRegistryDocument(raw) {
  const topEntries = ownDataEntries(raw);
  if (topEntries === null) {
    return {
      ok: false,
      failure: registryFailure(
        BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
        'benches.json root must be a plain object',
        { path: '$' },
        'document-not-object',
      ),
    };
  }
  const forbidden = scanForbiddenFields(raw, '', new Set());
  if (forbidden !== null) return { ok: false, failure: forbidden };
  const fields = new Map(topEntries);
  for (const key of fields.keys()) {
    if (!DOCUMENT_FIELD_SET.has(key)) {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.UNKNOWN_FIELD,
          `persisted document has unknown field ${safeLabel(key, 64)}`,
          { path: '$', field: safeLabel(key, 128) },
          'unknown-field',
        ),
      };
    }
  }
  for (const field of BENCH_REGISTRY_DOCUMENT_FIELDS) {
    if (!fields.has(field)) {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
          `persisted document is missing ${field}`,
          { path: '$', field },
          'missing-field',
        ),
      };
    }
  }

  const version = fields.get('version');
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || Object.is(version, -0)) {
    return {
      ok: false,
      failure: registryFailure(
        BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
        'persisted document version must be an integer',
        { path: '$.version', field: 'version' },
        'version-invalid',
      ),
    };
  }
  if (version !== BENCH_REGISTRY_VERSION) {
    return {
      ok: false,
      failure: registryFailure(
        BENCH_REGISTRY_ERROR_CODES.UNSUPPORTED_VERSION,
        'benches.json uses an unsupported version',
        { path: '$.version', field: 'version', expected: BENCH_REGISTRY_VERSION, actual: version },
        'unsupported-version',
      ),
    };
  }

  const revision = fields.get('revision');
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || Object.is(revision, -0)) {
    return {
      ok: false,
      failure: registryFailure(
        BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
        'persisted document revision must be a non-negative safe integer',
        { path: '$.revision', field: 'revision' },
        'revision-invalid',
      ),
    };
  }

  const projectsRaw = fields.get('projects');
  const projectEntries = ownDataEntries(projectsRaw);
  if (projectEntries === null) {
    return {
      ok: false,
      failure: registryFailure(
        BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
        'persisted projects must be a plain object',
        { path: '$.projects', field: 'projects' },
        'projects-invalid',
      ),
    };
  }
  projectEntries.sort(([left], [right]) => compareStrings(left, right));

  const projects = {};
  const stableOwners = new Map();
  for (const [projectKey, bucketRaw] of projectEntries) {
    const projectFailure = benchProjectKeyFailure(projectKey);
    if (projectFailure !== null) {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
          'persisted project key is invalid',
          {
            path: safePath(`projects.${projectKey}`),
            field: safeLabel(projectKey, 128),
            cause: projectFailure.reason ?? projectFailure.code ?? 'invalid-project-key',
          },
          'invalid-project-key',
        ),
      };
    }
    const bucketEntries = ownDataEntries(bucketRaw);
    if (bucketEntries === null) {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
          'persisted project bucket must be a plain object',
          { path: safePath(`projects.${projectKey}`), field: safeLabel(projectKey, 128) },
          'project-bucket-invalid',
        ),
      };
    }
    bucketEntries.sort(([left], [right]) => compareStrings(left, right));
    const bucket = {};
    const previousRecords = [];
    for (const [benchId, rawRecord] of bucketEntries) {
      if (!BENCH_ID_PATTERN.test(benchId)) {
        return {
          ok: false,
          failure: registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
            'persisted bench key must match bench-<32 lowercase hex>',
            { path: safePath(`projects.${projectKey}`), field: safeLabel(benchId, 128) },
            'invalid-bench-key',
          ),
        };
      }
      if (ownDataEntries(rawRecord) === null) {
        return {
          ok: false,
          failure: registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
            'persisted bench record must be a plain data object',
            { path: safePath(`projects.${projectKey}.${benchId}`) },
            'record-unreadable',
          ),
        };
      }
      const validated = validatePersistedBenchRecord(rawRecord);
      if (!validated.ok) return { ok: false, failure: validated };
      const bench = validated.bench;
      if (bench.benchId !== benchId) {
        return {
          ok: false,
          failure: registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
            'persisted bench key does not match record benchId',
            { path: safePath(`projects.${projectKey}.${benchId}`), field: 'benchId' },
            'bench-id-mismatch',
          ),
        };
      }
      if (bench.projectKey !== projectKey) {
        return {
          ok: false,
          failure: registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA,
            'persisted bench record projectKey does not match its project bucket',
            { path: safePath(`projects.${projectKey}.${benchId}`), field: 'projectKey' },
            'project-key-mismatch',
          ),
        };
      }
      const verified = verifyBenchId(bench);
      if (!verified.ok) return { ok: false, failure: verified };
      const duplicateTarget = checkDuplicateTarget(previousRecords, bench);
      if (!duplicateTarget.ok) return { ok: false, failure: duplicateTarget };
      for (const binding of bench.bindings) {
        const owner = stableOwners.get(binding.stableDeviceId);
        if (owner !== undefined && (owner.projectKey !== projectKey || owner.benchId !== benchId)) {
          return {
            ok: false,
            failure: benchFailure(
              BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND,
              'persisted document binds one stableDeviceId to more than one bench record',
              {
                stableDeviceId: binding.stableDeviceId,
                projectKey,
                benchId,
                existingProjectKey: owner.projectKey,
                existingBenchId: owner.benchId,
              },
              'device-already-bound',
            ),
          };
        }
        stableOwners.set(binding.stableDeviceId, { projectKey, benchId });
      }
      previousRecords.push(bench);
      defineDataProperty(bucket, benchId, bench);
    }
    defineDataProperty(projects, projectKey, bucket);
  }

  return { ok: true, document: { version, revision, projects } };
}

/** 内部：解析文本并校验文档；成功返回可变映射（记录本身冻结）。 */
function parseDocumentText(rawText) {
  if (typeof rawText !== 'string') {
    return {
      ok: false,
      failure: registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, 'bench registry document text must be a string', {}, 'text-required'),
    };
  }
  if (/^[ \t\r\n]*$/u.test(rawText)) {
    return {
      ok: false,
      failure: registryFailure(
        BENCH_REGISTRY_ERROR_CODES.DOCUMENT_EMPTY,
        'benches.json exists but is empty',
        { path: '$' },
        'empty-file',
      ),
    };
  }
  const parsed = parseJsonStrict(rawText);
  if (!parsed.ok) return { ok: false, failure: parsed.failure };
  return normalizeBenchRegistryDocument(parsed.value);
}

/** 公共模型守卫：严格解析 benches.json 文本（重复键检测 + schema/字段校验）。 */
export function parseBenchRegistryDocument(rawText) {
  try {
    const result = parseDocumentText(rawText);
    if (!result.ok) return result.failure;
    return Object.freeze({ ok: true, document: deepFreeze(clonePlain(result.document)) });
  } catch {
    return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'benches.json cannot be parsed', {}, 'invalid-json');
  }
}

/** 公共模型守卫：校验内存中的持久文档对象（不接受访问器/非普通对象/运行时/派生字段）。 */
export function validateBenchRegistryDocument(raw) {
  try {
    const result = normalizeBenchRegistryDocument(raw);
    if (!result.ok) return result.failure;
    return Object.freeze({ ok: true, document: deepFreeze(clonePlain(result.document)) });
  } catch {
    return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'benches.json document cannot be read', {}, 'document-unreadable');
  }
}

export function isBenchRegistryDocument(value) {
  try {
    return validateBenchRegistryDocument(value).ok === true;
  } catch {
    return false;
  }
}

/* ─────────────────────────── 规范化序列化 ─────────────────────────── */

function canonicalizeBinding(binding) {
  const out = {};
  for (const field of BINDING_FIELDS) {
    if (Object.hasOwn(binding, field) && binding[field] !== undefined) {
      defineDataProperty(out, field, clonePlain(binding[field]));
    }
  }
  return out;
}

function canonicalizeRecord(record) {
  const out = {};
  for (const field of BENCH_RECORD_FIELDS) {
    if (field === 'bindings') {
      defineDataProperty(out, field, record.bindings.map(canonicalizeBinding));
    } else {
      defineDataProperty(out, field, clonePlain(record[field]));
    }
  }
  for (const field of BENCH_RECORD_OPTIONAL_FIELDS) {
    if (Object.hasOwn(record, field) && record[field] !== undefined) {
      defineDataProperty(out, field, clonePlain(record[field]));
    }
  }
  return out;
}

function canonicalizeDocument(document) {
  const projects = {};
  for (const projectKey of Object.keys(document.projects).sort(compareStrings)) {
    const source = document.projects[projectKey];
    const bucket = {};
    for (const benchId of Object.keys(source).sort(compareStrings)) {
      defineDataProperty(bucket, benchId, canonicalizeRecord(source[benchId]));
    }
    defineDataProperty(projects, projectKey, bucket);
  }
  return { version: document.version, revision: document.revision, projects };
}

function defaultSerialize(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/* ─────────────────────────── 默认文件系统适配器 ─────────────────────────── */

async function defaultFsyncFile(filePath) {
  // Windows 的 FlushFileBuffers（FileHandle.sync）要求句柄带写权限，只读 'r' 会返回 EPERM；
  // 临时文件由本模块在 fsync 前创建并 chmod 0600（POSIX），用 'r+' 打开不改变权限，
  // 同时覆盖 POSIX 与 Windows 的文件持久化路径。
  const handle = await nodeOpen(filePath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function defaultFsyncDirectory(directoryPath) {
  const handle = await nodeOpen(directoryPath, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const DEFAULT_FILE_SYSTEM = Object.freeze({
  readFile: nodeReadFile,
  writeFile: nodeWriteFile,
  rename: nodeRename,
  mkdir: nodeMkdir,
  chmod: nodeChmod,
  unlink: nodeUnlink,
  fsyncFile: defaultFsyncFile,
  fsyncDirectory: defaultFsyncDirectory,
});

const REQUIRED_FS_METHODS = Object.freeze([
  'readFile', 'writeFile', 'rename', 'mkdir', 'chmod', 'unlink', 'fsyncFile', 'fsyncDirectory',
]);

function assertFileSystem(fileSystem) {
  if (fileSystem === null || typeof fileSystem !== 'object') {
    throw new TypeError('bench registry requires a file system object');
  }
  for (const name of REQUIRED_FS_METHODS) {
    if (typeof fileSystem[name] !== 'function') {
      throw new TypeError(`bench registry file system must provide ${name}()`);
    }
  }
}

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`bench registry ${name} must be a non-empty string`);
  }
  return value;
}

let fallbackTmpCounter = 0;

/* ─────────────────────────── 事务式注册表 ─────────────────────────── */

export class BenchRegistry {
  #path;
  #fs;
  #platform;
  #tmpIdFactory;
  #serialize;
  #queue = Promise.resolve();

  constructor({
    path,
    fs = DEFAULT_FILE_SYSTEM,
    platform = process.platform,
    now = Date.now,
    tmpIdFactory = undefined,
    serialize = defaultSerialize,
  } = {}) {
    this.#path = assertNonEmptyString(path, 'path');
    assertFileSystem(fs);
    if (typeof platform !== 'string' || platform.trim().length === 0) {
      throw new TypeError('bench registry platform must be a non-empty string');
    }
    if (typeof now !== 'function') throw new TypeError('bench registry now must be a function');
    if (typeof serialize !== 'function') throw new TypeError('bench registry serialize must be a function');
    if (tmpIdFactory !== undefined && typeof tmpIdFactory !== 'function') {
      throw new TypeError('bench registry tmpIdFactory must be a function');
    }
    this.#fs = fs;
    this.#platform = platform;
    this.#serialize = serialize;
    this.#tmpIdFactory = tmpIdFactory ?? (() => {
      fallbackTmpCounter += 1;
      let stamp = 0;
      try {
        const value = now();
        if (typeof value === 'number' && Number.isFinite(value)) stamp = Math.trunc(value);
      } catch {
        stamp = 0;
      }
      return `${process.pid.toString(36)}-${stamp.toString(36)}-${fallbackTmpCounter.toString(36)}`;
    });
  }

  /** 文档绝对/注入路径（不是秘密）。 */
  get path() {
    return this.#path;
  }

  #enqueue(operation) {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.catch(() => {});
    return next;
  }

  /** 等待当前排队事务全部结束（测试/关闭用）。 */
  flush() {
    return this.#queue;
  }

  async #readState() {
    let raw;
    try {
      raw = await this.#fs.readFile(this.#path, 'utf8');
    } catch (error) {
      if (isEnoent(error)) {
        return { ok: true, exists: false, rawText: null, document: emptyDocument() };
      }
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE,
          'bench registry storage is unavailable',
          { path: safePath(this.#path), cause: errorCodeOf(error) },
          'read-failed',
        ),
      };
    }
    let text;
    if (typeof raw === 'string') text = raw;
    else if (raw instanceof Uint8Array) text = Buffer.from(raw).toString('utf8');
    else {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE,
          'bench registry read did not return text',
          { path: safePath(this.#path) },
          'read-failed',
        ),
      };
    }
    const parsed = parseDocumentText(text);
    if (!parsed.ok) return { ok: false, failure: parsed.failure };
    return { ok: true, exists: true, rawText: text, document: parsed.document };
  }

  async #safeUnlink(targetPath) {
    try {
      await this.#fs.unlink(targetPath);
    } catch {
      // 临时文件清理失败不影响可见文档；保留失败结果。
    }
  }

  #writeFailure(stage, error, extra = {}) {
    return registryFailure(
      BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED,
      'bench registry write failed',
      {
        stage,
        committed: false,
        visibility: 'old',
        cause: errorCodeOf(error),
        ...extra,
      },
      'write-failed',
    );
  }

  async #rollbackDirectorySyncFailure(previous, cause, isWindows, directory) {
    const causeText = errorCodeOf(cause);
    const failed = (extra) => registryFailure(
      BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED,
      extra.rolledBack === true
        ? 'bench registry write failed and was rolled back'
        : 'bench registry write failed; rollback also failed',
      { stage: 'fsync-directory', cause: causeText, ...extra },
      'write-failed',
    );
    if (previous.exists && typeof previous.rawText === 'string') {
      let rollbackId;
      try {
        rollbackId = this.#tmpIdFactory();
      } catch {
        rollbackId = 'rollback';
      }
      if (typeof rollbackId !== 'string' || rollbackId.length === 0
        || rollbackId.includes('/') || rollbackId.includes('\\')) {
        rollbackId = 'rollback';
      }
      const rollbackPath = `${this.#path}.${rollbackId}.rollback.tmp`;
      try {
        const options = isWindows
          ? { encoding: 'utf8' }
          : { encoding: 'utf8', mode: BENCH_REGISTRY_FILE_MODE };
        await this.#fs.writeFile(rollbackPath, previous.rawText, options);
        if (!isWindows) await this.#fs.chmod(rollbackPath, BENCH_REGISTRY_FILE_MODE);
        await this.#fs.fsyncFile(rollbackPath);
        await this.#fs.rename(rollbackPath, this.#path);
        if (!isWindows) {
          try {
            await this.#fs.fsyncDirectory(directory);
          } catch {
            // 旧可见内容已经恢复；目录项持久性无法再次确认，按可见旧版返回失败。
          }
        }
        return failed({ committed: false, rolledBack: true, visibility: 'old' });
      } catch (rollbackError) {
        await this.#safeUnlink(rollbackPath);
        return failed({
          committed: true,
          rolledBack: false,
          visibility: 'new',
          rollbackCause: errorCodeOf(rollbackError),
        });
      }
    }
    try {
      await this.#fs.unlink(this.#path);
      if (!isWindows) {
        try {
          await this.#fs.fsyncDirectory(directory);
        } catch {
          // 目标已删除，旧状态（不存在）可见。
        }
      }
      return failed({ committed: false, rolledBack: true, visibility: 'old' });
    } catch (rollbackError) {
      if (isEnoent(rollbackError)) {
        return failed({ committed: false, rolledBack: true, visibility: 'old' });
      }
      return failed({
        committed: true,
        rolledBack: false,
        visibility: 'new',
        rollbackCause: errorCodeOf(rollbackError),
      });
    }
  }

  async #writeDocument(document, previous) {
    const isWindows = this.#platform === 'win32';
    const directory = dirname(this.#path);
    const canonical = canonicalizeDocument(document);

    // 1) 序列化 + 回环校验：序列化失败或产物不是精确的新文档时，磁盘保持不变。
    let text;
    try {
      text = this.#serialize(canonical);
    } catch (error) {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED,
          'bench registry serialization failed',
          { stage: 'serialize', committed: false, visibility: 'old', cause: errorCodeOf(error) },
          'serialize-failed',
        ),
      };
    }
    if (typeof text !== 'string') {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED,
          'bench registry serializer must return a string',
          { stage: 'serialize', committed: false, visibility: 'old', cause: 'non-string-serialization' },
          'serialize-failed',
        ),
      };
    }
    const reparsed = parseDocumentText(text);
    if (!reparsed.ok) {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED,
          'bench registry serialization did not produce a valid document',
          {
            stage: 'serialize',
            committed: false,
            visibility: 'old',
            cause: reparsed.failure.reason ?? reparsed.failure.code,
          },
          'serialize-failed',
        ),
      };
    }
    if (JSON.stringify(canonicalizeDocument(reparsed.document)) !== JSON.stringify(canonical)) {
      return {
        ok: false,
        failure: registryFailure(
          BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED,
          'bench registry serialization did not preserve the document',
          { stage: 'serialize', committed: false, visibility: 'old', cause: 'roundtrip-mismatch' },
          'serialize-failed',
        ),
      };
    }

    // 2) 临时文件 → 权限 → fsync 文件 → rename → fsync 目录。
    let tempPath = null;
    let stage = 'mkdir';
    try {
      await this.#fs.mkdir(directory, { recursive: true, ...(isWindows ? {} : { mode: 0o700 }) });
      stage = 'temp-path';
      const tmpId = this.#tmpIdFactory();
      if (typeof tmpId !== 'string' || tmpId.length === 0
        || tmpId.includes('/') || tmpId.includes('\\') || tmpId === '.') {
        const invalid = new Error('invalid temporary identifier');
        invalid.code = 'EINVAL';
        throw invalid;
      }
      tempPath = `${this.#path}.${tmpId}.tmp`;
      stage = 'write-temp';
      const writeOptions = isWindows
        ? { encoding: 'utf8' }
        : { encoding: 'utf8', mode: BENCH_REGISTRY_FILE_MODE };
      await this.#fs.writeFile(tempPath, text, writeOptions);
      if (!isWindows) {
        stage = 'chmod';
        await this.#fs.chmod(tempPath, BENCH_REGISTRY_FILE_MODE);
      }
      stage = 'fsync-file';
      await this.#fs.fsyncFile(tempPath);
      stage = 'rename';
      await this.#fs.rename(tempPath, this.#path);
      tempPath = null;
      if (!isWindows) {
        stage = 'fsync-directory';
        await this.#fs.fsyncDirectory(directory);
      }
      return { ok: true };
    } catch (error) {
      if (tempPath !== null) await this.#safeUnlink(tempPath);
      if (stage === 'fsync-directory') {
        const failure = await this.#rollbackDirectorySyncFailure(previous, error, isWindows, directory);
        return { ok: false, failure };
      }
      return { ok: false, failure: this.#writeFailure(stage, error) };
    }
  }

  /* ─────────────────────────── 参数与记录校验辅助 ─────────────────────────── */

  #readArgs(value, allowedFields, requiredFields, label = 'argument') {
    if (!isPlainRecord(value)) {
      return {
        ok: false,
        failure: registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, `${label} must be a plain object`, {}, 'invalid-argument'),
      };
    }
    const entries = ownDataEntries(value);
    if (entries === null) {
      return {
        ok: false,
        failure: registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, `${label} cannot be read safely`, {}, 'invalid-argument'),
      };
    }
    const fields = {};
    for (const [key, child] of entries) {
      if (!allowedFields.includes(key)) {
        return {
          ok: false,
          failure: registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
            `unknown ${label} field ${safeLabel(key, 64)}`,
            { field: safeLabel(key, 128) },
            'unknown-argument',
          ),
        };
      }
      defineDataProperty(fields, key, child);
    }
    for (const field of requiredFields) {
      if (!Object.hasOwn(fields, field)) {
        return {
          ok: false,
          failure: registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
            `missing ${label} field ${field}`,
            { field },
            'missing-argument',
          ),
        };
      }
    }
    return { ok: true, fields };
  }

  #readReadOptions(options) {
    if (options === undefined || options === null) return { ok: true, expectedRevision: undefined };
    if (!isPlainRecord(options)) {
      return {
        ok: false,
        failure: registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_OPTIONS, 'read options must be a plain object', {}, 'invalid-options'),
      };
    }
    const entries = ownDataEntries(options);
    if (entries === null) {
      return {
        ok: false,
        failure: registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_OPTIONS, 'read options cannot be read safely', {}, 'invalid-options'),
      };
    }
    let expectedRevision;
    for (const [key, child] of entries) {
      if (key !== 'expectedRevision') {
        return {
          ok: false,
          failure: registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_OPTIONS,
            `unknown read option ${safeLabel(key, 64)}`,
            { field: safeLabel(key, 128) },
            'unknown-option',
          ),
        };
      }
      expectedRevision = child;
    }
    return { ok: true, expectedRevision };
  }

  #validateRecordCandidate(bench, hostEvidence) {
    if (hostEvidence !== undefined) {
      return validateBenchRecord(bench, hostEvidence);
    }
    return validatePersistedBenchRecord(bench);
  }

  #projectKeyFailure(projectKey) {
    return benchProjectKeyFailure(projectKey);
  }

  #benchIdArgumentFailure(benchId) {
    if (typeof benchId !== 'string' || !BENCH_ID_PATTERN.test(benchId)) {
      return registryFailure(
        BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
        'benchId must match bench-<32 lowercase hex>',
        { field: 'benchId' },
        'invalid-bench-id',
      );
    }
    return null;
  }

  #checkStableDeviceConflicts(document, projectKey, benchId, candidate) {
    const candidateIds = new Set(candidate.bindings.map((binding) => binding.stableDeviceId));
    if (candidateIds.size === 0) return null;
    for (const [otherProjectKey, bucket] of Object.entries(document.projects)) {
      for (const [otherBenchId, other] of Object.entries(bucket)) {
        if (otherProjectKey === projectKey && otherBenchId === benchId) continue;
        for (const binding of other.bindings) {
          if (!candidateIds.has(binding.stableDeviceId)) continue;
          return benchFailure(
            BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND,
            'stableDeviceId is already bound to another bench record',
            {
              stableDeviceId: binding.stableDeviceId,
              projectKey,
              benchId,
              existingProjectKey: otherProjectKey,
              existingBenchId: otherBenchId,
            },
            'device-already-bound',
          );
        }
      }
    }
    return null;
  }

  #assertRecordScope(bench, projectKey, expectedBenchId) {
    if (bench.projectKey !== projectKey) {
      return benchFailure(
        BENCH_ERROR_CODES.SCOPE_REQUIRED,
        'bench record projectKey does not match the transaction project scope',
        { projectKey, recordProjectKey: bench.projectKey },
        'project-scope-mismatch',
      );
    }
    if (expectedBenchId !== undefined && bench.benchId !== expectedBenchId) {
      return registryFailure(
        BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
        'benchId is immutable within a record update',
        { field: 'benchId', benchId: expectedBenchId },
        'bench-id-immutable',
      );
    }
    const verified = verifyBenchId(bench);
    if (!verified.ok) return verified;
    return null;
  }

  #nextDocumentRevision(document) {
    const next = nextRevision(document.revision);
    if (!next.ok) return next;
    document.revision = next.revision;
    return null;
  }

  /* ─────────────────────────── 读事务 ─────────────────────────── */

  /**
   * 列出指定项目的 bench 记录（仅本项目可见；按 benchId 排序）。
   * @param {string} projectKey
   * @param {{ expectedRevision?: number }} [options]
   */
  async list(projectKey, options = undefined) {
    return this.#enqueue(async () => {
      try {
        const projectFailure = this.#projectKeyFailure(projectKey);
        if (projectFailure !== null) return projectFailure;
        const readOptions = this.#readReadOptions(options);
        if (!readOptions.ok) return readOptions.failure;
        const state = await this.#readState();
        if (!state.ok) return state.failure;
        const revisionCheck = compareOptionalRevision(readOptions.expectedRevision, state.document.revision);
        if (!revisionCheck.ok) return revisionCheck;
        const bucket = state.document.projects[projectKey];
        const benches = bucket === undefined
          ? []
          : Object.keys(bucket).sort(compareStrings).map((benchId) => freezeClone(bucket[benchId]));
        return Object.freeze({
          ok: true,
          projectKey,
          revision: state.document.revision,
          benches: Object.freeze(benches),
        });
      } catch {
        return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench registry read failed', {}, 'read-failed');
      }
    });
  }

  /**
   * 读取指定项目内的一条 bench 记录；跨项目或不存在返回 `{ ok: true, bench: null }`。
   * @param {string} projectKey
   * @param {string} benchId
   * @param {{ expectedRevision?: number }} [options]
   */
  async get(projectKey, benchId, options = undefined) {
    return this.#enqueue(async () => {
      try {
        const projectFailure = this.#projectKeyFailure(projectKey);
        if (projectFailure !== null) return projectFailure;
        const benchIdFailure = this.#benchIdArgumentFailure(benchId);
        if (benchIdFailure !== null) return benchIdFailure;
        const readOptions = this.#readReadOptions(options);
        if (!readOptions.ok) return readOptions.failure;
        const state = await this.#readState();
        if (!state.ok) return state.failure;
        const revisionCheck = compareOptionalRevision(readOptions.expectedRevision, state.document.revision);
        if (!revisionCheck.ok) return revisionCheck;
        const bucket = state.document.projects[projectKey];
        const record = bucket !== undefined && Object.hasOwn(bucket, benchId) ? bucket[benchId] : null;
        return Object.freeze({
          ok: true,
          projectKey,
          revision: state.document.revision,
          bench: record === null ? null : freezeClone(record),
        });
      } catch {
        return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench registry read failed', {}, 'read-failed');
      }
    });
  }

  /* ─────────────────────────── band 写事务（记录级 revision CAS） ─────────────────────────── */

  /**
   * 新建或替换一条 bench 记录（记录级 CAS）。
   * - 新建：`expectedRevision` 必须为 0，且 `bench.bindingRevision` 必须为 0；
   * - 更新：`expectedRevision` 必须等于现有 `bindingRevision`，且 `bench.bindingRevision`
   *   必须等于 `nextRevision(actual)`。
   * 传入 `hostEvidence` 时使用 P1 live 校验（要求 Host 签发的证据匹配）；省略时使用
   * P1 持久记录离线校验（schema/秘密字段/身份形状），绑定准入仍由上游服务负责。
   */
  async put(args) {
    return this.#enqueue(async () => {
      try {
        const readArgs = this.#readArgs(
          args,
          ['projectKey', 'bench', 'expectedRevision', 'hostEvidence'],
          ['projectKey', 'bench'],
          'put argument',
        );
        if (!readArgs.ok) return readArgs.failure;
        const { projectKey, bench, expectedRevision, hostEvidence } = readArgs.fields;
        const projectFailure = this.#projectKeyFailure(projectKey);
        if (projectFailure !== null) return projectFailure;

        const state = await this.#readState();
        if (!state.ok) return state.failure;
        const document = state.document;

        const validated = this.#validateRecordCandidate(bench, hostEvidence);
        if (!validated.ok) return validated;
        const record = validated.bench;
        const scopeFailure = this.#assertRecordScope(record, projectKey, undefined);
        if (scopeFailure !== null) return scopeFailure;

        const existingBucket = document.projects[projectKey];
        const existing = existingBucket !== undefined && Object.hasOwn(existingBucket, record.benchId)
          ? existingBucket[record.benchId]
          : null;

        if (existing === null) {
          const revisionCheck = compareExpectedRevision(expectedRevision, 0);
          if (!revisionCheck.ok) return revisionCheck;
          const recordRevisionCheck = compareExpectedRevision(record.bindingRevision, 0);
          if (!recordRevisionCheck.ok) return recordRevisionCheck;
        } else {
          const revisionCheck = compareExpectedRevision(expectedRevision, existing.bindingRevision);
          if (!revisionCheck.ok) return revisionCheck;
          const next = nextRevision(existing.bindingRevision);
          if (!next.ok) return next;
          if (record.bindingRevision !== next.revision) {
            return benchFailure(
              BENCH_ERROR_CODES.REVISION_CONFLICT,
              'updated bench record bindingRevision must equal the next revision',
              {
                expectedRevision: next.revision,
                actualRevision: record.bindingRevision,
                field: 'bindingRevision',
              },
              'binding-revision-mismatch',
            );
          }
        }

        const existingRecords = existingBucket === undefined ? [] : Object.values(existingBucket);
        const duplicateTarget = checkDuplicateTarget(existingRecords, record);
        if (!duplicateTarget.ok) return duplicateTarget;
        const stableConflict = this.#checkStableDeviceConflicts(document, projectKey, record.benchId, record);
        if (stableConflict !== null) return stableConflict;

        const nextDocumentRevision = nextRevision(document.revision);
        if (!nextDocumentRevision.ok) return nextDocumentRevision;

        const bucket = existingBucket ?? {};
        if (existingBucket === undefined) defineDataProperty(document.projects, projectKey, bucket);
        defineDataProperty(bucket, record.benchId, record);
        document.revision = nextDocumentRevision.revision;

        const committed = await this.#writeDocument(document, { exists: state.exists, rawText: state.rawText });
        if (!committed.ok) return committed.failure;
        return Object.freeze({
          ok: true,
          projectKey,
          revision: document.revision,
          created: existing === null,
          bench: freezeClone(record),
        });
      } catch {
        return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench registry transaction failed', {}, 'transaction-failed');
      }
    });
  }

  /**
   * 队列内 read-modify-write 更新（记录级 CAS）：
   * 读取当前记录 → 比较 `expectedRevision` 与 `bindingRevision` → 调用 `apply(clone)` →
   * 校验返回记录并把 `bindingRevision` 设为 `nextRevision(actual)` → 检查冲突 → 原子写入。
   * 两笔并发更新不同 bench 都不会丢更新；同一 bench 的并发 CAS 只有一方成功。
   */
  async updateBench(args) {
    return this.#enqueue(async () => {
      try {
        const readArgs = this.#readArgs(
          args,
          ['projectKey', 'benchId', 'expectedRevision', 'apply', 'hostEvidence'],
          ['projectKey', 'benchId', 'apply'],
          'updateBench argument',
        );
        if (!readArgs.ok) return readArgs.failure;
        const { projectKey, benchId, expectedRevision, apply, hostEvidence } = readArgs.fields;
        const projectFailure = this.#projectKeyFailure(projectKey);
        if (projectFailure !== null) return projectFailure;
        const benchIdFailure = this.#benchIdArgumentFailure(benchId);
        if (benchIdFailure !== null) return benchIdFailure;
        if (typeof apply !== 'function') {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
            'updateBench apply must be a function',
            { field: 'apply' },
            'invalid-argument',
          );
        }

        const state = await this.#readState();
        if (!state.ok) return state.failure;
        const document = state.document;
        const bucket = document.projects[projectKey];
        const existing = bucket !== undefined && Object.hasOwn(bucket, benchId) ? bucket[benchId] : null;
        if (existing === null) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.BENCH_NOT_FOUND,
            'bench record not found in project',
            { projectKey, benchId },
            'bench-not-found',
          );
        }
        const revisionCheck = compareExpectedRevision(expectedRevision, existing.bindingRevision);
        if (!revisionCheck.ok) return revisionCheck;
        const next = nextRevision(existing.bindingRevision);
        if (!next.ok) return next;

        let proposed;
        try {
          proposed = await apply(freezeClone(existing));
        } catch (error) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.MUTATION_FAILED,
            'bench record update callback failed',
            { cause: errorCodeOf(error) },
            'mutation-failed',
          );
        }
        const proposedEntries = ownDataEntries(proposed);
        if (proposedEntries === null) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.MUTATION_FAILED,
            'bench record update callback must return a plain object',
            {},
            'mutation-failed',
          );
        }
        const candidateInput = {};
        for (const [key, value] of proposedEntries) {
          if (key === 'bindingRevision') continue;
          defineDataProperty(candidateInput, key, value);
        }
        defineDataProperty(candidateInput, 'bindingRevision', next.revision);

        const validated = this.#validateRecordCandidate(candidateInput, hostEvidence);
        if (!validated.ok) return validated;
        const record = validated.bench;
        const scopeFailure = this.#assertRecordScope(record, projectKey, benchId);
        if (scopeFailure !== null) return scopeFailure;

        const existingRecords = Object.values(bucket);
        const duplicateTarget = checkDuplicateTarget(existingRecords, record);
        if (!duplicateTarget.ok) return duplicateTarget;
        const stableConflict = this.#checkStableDeviceConflicts(document, projectKey, benchId, record);
        if (stableConflict !== null) return stableConflict;

        const nextDocumentRevision = nextRevision(document.revision);
        if (!nextDocumentRevision.ok) return nextDocumentRevision;
        defineDataProperty(bucket, benchId, record);
        document.revision = nextDocumentRevision.revision;

        const committed = await this.#writeDocument(document, { exists: state.exists, rawText: state.rawText });
        if (!committed.ok) return committed.failure;
        return Object.freeze({
          ok: true,
          projectKey,
          revision: document.revision,
          bench: freezeClone(record),
        });
      } catch {
        return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench registry transaction failed', {}, 'transaction-failed');
      }
    });
  }

  /** 删除一条 bench 记录（记录级 CAS）；移除最后一条后剪掉空项目桶。 */
  async removeBench(args) {
    return this.#enqueue(async () => {
      try {
        const readArgs = this.#readArgs(
          args,
          ['projectKey', 'benchId', 'expectedRevision'],
          ['projectKey', 'benchId'],
          'removeBench argument',
        );
        if (!readArgs.ok) return readArgs.failure;
        const { projectKey, benchId, expectedRevision } = readArgs.fields;
        const projectFailure = this.#projectKeyFailure(projectKey);
        if (projectFailure !== null) return projectFailure;
        const benchIdFailure = this.#benchIdArgumentFailure(benchId);
        if (benchIdFailure !== null) return benchIdFailure;

        const state = await this.#readState();
        if (!state.ok) return state.failure;
        const document = state.document;
        const bucket = document.projects[projectKey];
        const existing = bucket !== undefined && Object.hasOwn(bucket, benchId) ? bucket[benchId] : null;
        if (existing === null) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.BENCH_NOT_FOUND,
            'bench record not found in project',
            { projectKey, benchId },
            'bench-not-found',
          );
        }
        const revisionCheck = compareExpectedRevision(expectedRevision, existing.bindingRevision);
        if (!revisionCheck.ok) return revisionCheck;
        const nextDocumentRevision = nextRevision(document.revision);
        if (!nextDocumentRevision.ok) return nextDocumentRevision;

        delete bucket[benchId];
        if (Object.keys(bucket).length === 0) delete document.projects[projectKey];
        document.revision = nextDocumentRevision.revision;

        const committed = await this.#writeDocument(document, { exists: state.exists, rawText: state.rawText });
        if (!committed.ok) return committed.failure;
        return Object.freeze({
          ok: true,
          projectKey,
          revision: document.revision,
          removed: freezeClone(existing),
        });
      } catch {
        return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench registry transaction failed', {}, 'transaction-failed');
      }
    });
  }

  /* ─────────────────────────── 项目生命周期事务（文档 revision CAS） ─────────────────────────── */

  /**
   * 删除项目桶。
   * - 项目不存在：幂等成功，不写盘不递增 revision；
   * - 项目仍有 bench 且未传 `releaseBenches: true`：拒绝（project-not-empty），零副作用；
   * - `releaseBenches: true`：同一事务释放全部 bench 并删除项目桶，返回被释放记录；
   * - 空项目桶：直接删除并递增 revision。
   */
  async deleteProject(args) {
    return this.#enqueue(async () => {
      try {
        const readArgs = this.#readArgs(
          args,
          ['projectKey', 'expectedRevision', 'releaseBenches'],
          ['projectKey'],
          'deleteProject argument',
        );
        if (!readArgs.ok) return readArgs.failure;
        const { projectKey, expectedRevision } = readArgs.fields;
        const releaseBenches = readArgs.fields.releaseBenches;
        if (releaseBenches !== undefined && typeof releaseBenches !== 'boolean') {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
            'deleteProject releaseBenches must be boolean',
            { field: 'releaseBenches' },
            'invalid-argument',
          );
        }
        const projectFailure = this.#projectKeyFailure(projectKey);
        if (projectFailure !== null) return projectFailure;

        const state = await this.#readState();
        if (!state.ok) return state.failure;
        const document = state.document;
        const revisionCheck = compareExpectedRevision(expectedRevision, document.revision);
        if (!revisionCheck.ok) return revisionCheck;
        if (!Object.hasOwn(document.projects, projectKey)) {
          return Object.freeze({
            ok: true,
            projectKey,
            revision: document.revision,
            deleted: false,
            releasedBenches: Object.freeze([]),
          });
        }
        const bucket = document.projects[projectKey];
        const benchIds = Object.keys(bucket).sort(compareStrings);
        if (benchIds.length > 0 && releaseBenches !== true) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.PROJECT_NOT_EMPTY,
            'project still has bench records; pass releaseBenches: true to release them atomically',
            { projectKey, benchCount: benchIds.length },
            'project-not-empty',
          );
        }
        const released = benchIds.map((benchId) => freezeClone(bucket[benchId]));
        const nextDocumentRevision = nextRevision(document.revision);
        if (!nextDocumentRevision.ok) return nextDocumentRevision;
        delete document.projects[projectKey];
        document.revision = nextDocumentRevision.revision;

        const committed = await this.#writeDocument(document, { exists: state.exists, rawText: state.rawText });
        if (!committed.ok) return committed.failure;
        return Object.freeze({
          ok: true,
          projectKey,
          revision: document.revision,
          deleted: true,
          releasedBenches: Object.freeze(released),
        });
      } catch {
        return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench registry transaction failed', {}, 'transaction-failed');
      }
    });
  }

  /**
   * 原子恢复旧项目的 bench 记录（通常是 `deleteProject({ releaseBenches: true })` 的返回值）。
   * 只允许恢复到不存在或空的项目桶；任何记录/目标/设备冲突使整笔事务失败且不写盘。
   */
  async restoreProject(args) {
    return this.#enqueue(async () => {
      try {
        const readArgs = this.#readArgs(
          args,
          ['projectKey', 'benches', 'expectedRevision'],
          ['projectKey', 'benches'],
          'restoreProject argument',
        );
        if (!readArgs.ok) return readArgs.failure;
        const { projectKey, benches, expectedRevision } = readArgs.fields;
        const projectFailure = this.#projectKeyFailure(projectKey);
        if (projectFailure !== null) return projectFailure;
        const benchesSnapshot = snapshotArrayData(benches, { accessors: 'reject' });
        if (!benchesSnapshot.ok) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
            'restoreProject benches must be an array of plain data records',
            { field: 'benches' },
            'invalid-argument',
          );
        }
        if (benchesSnapshot.value.length > BENCH_REGISTRY_MAX_RESTORE_BENCHES) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
            'restoreProject benches exceeds the maximum supported batch',
            { field: 'benches', max: BENCH_REGISTRY_MAX_RESTORE_BENCHES },
            'invalid-argument',
          );
        }

        const state = await this.#readState();
        if (!state.ok) return state.failure;
        const document = state.document;
        const revisionCheck = compareExpectedRevision(expectedRevision, document.revision);
        if (!revisionCheck.ok) return revisionCheck;
        const existingBucket = document.projects[projectKey];
        if (existingBucket !== undefined && Object.keys(existingBucket).length > 0) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.PROJECT_NOT_EMPTY,
            'cannot restore into a project that already has bench records',
            { projectKey, benchCount: Object.keys(existingBucket).length },
            'project-not-empty',
          );
        }
        if (benchesSnapshot.value.length === 0) {
          return Object.freeze({
            ok: true,
            projectKey,
            revision: document.revision,
            restored: Object.freeze([]),
          });
        }

        const bucket = {};
        const restored = [];
        const previousRecords = [];
        const batchStableOwners = new Map();
        for (const rawBench of benchesSnapshot.value) {
          const validated = validatePersistedBenchRecord(rawBench);
          if (!validated.ok) return validated;
          const record = validated.bench;
          const scopeFailure = this.#assertRecordScope(record, projectKey, undefined);
          if (scopeFailure !== null) return scopeFailure;
          if (Object.hasOwn(bucket, record.benchId)) {
            return benchFailure(
              BENCH_ERROR_CODES.DUPLICATE_BINDING,
              'restoreProject contains duplicate benchId records',
              { benchId: record.benchId, projectKey },
              'duplicate-bench-id',
            );
          }
          const duplicateTarget = checkDuplicateTarget(previousRecords, record);
          if (!duplicateTarget.ok) return duplicateTarget;
          const stableConflict = this.#checkStableDeviceConflicts(document, projectKey, record.benchId, record);
          if (stableConflict !== null) return stableConflict;
          for (const binding of record.bindings) {
            const batchOwner = batchStableOwners.get(binding.stableDeviceId);
            if (batchOwner !== undefined) {
              return benchFailure(
                BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND,
                'restoreProject contains records that bind the same stableDeviceId',
                {
                  stableDeviceId: binding.stableDeviceId,
                  projectKey,
                  benchId: record.benchId,
                  existingBenchId: batchOwner,
                },
                'device-already-bound',
              );
            }
            batchStableOwners.set(binding.stableDeviceId, record.benchId);
          }
          previousRecords.push(record);
          defineDataProperty(bucket, record.benchId, record);
          restored.push(record);
        }

        const nextDocumentRevision = nextRevision(document.revision);
        if (!nextDocumentRevision.ok) return nextDocumentRevision;
        defineDataProperty(document.projects, projectKey, bucket);
        document.revision = nextDocumentRevision.revision;

        const committed = await this.#writeDocument(document, { exists: state.exists, rawText: state.rawText });
        if (!committed.ok) return committed.failure;
        return Object.freeze({
          ok: true,
          projectKey,
          revision: document.revision,
          restored: Object.freeze(restored.map((record) => freezeClone(record))),
        });
      } catch {
        return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench registry transaction failed', {}, 'transaction-failed');
      }
    });
  }

  /**
   * 清理孤立项目键：删除不在 `knownProjectKeys` 中的全部项目桶及其 bench（同一事务）。
   * 项目键逐字、大小写敏感比较；返回被删除键和被释放的 bench（含 projectKey）以便归档/恢复。
   */
  async pruneOrphanProjects(args) {
    return this.#enqueue(async () => {
      try {
        const readArgs = this.#readArgs(
          args,
          ['knownProjectKeys', 'expectedRevision'],
          ['knownProjectKeys'],
          'pruneOrphanProjects argument',
        );
        if (!readArgs.ok) return readArgs.failure;
        const { knownProjectKeys, expectedRevision } = readArgs.fields;
        const knownSnapshot = snapshotArrayData(knownProjectKeys, { accessors: 'reject' });
        if (!knownSnapshot.ok) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
            'knownProjectKeys must be an array of project keys',
            { field: 'knownProjectKeys' },
            'invalid-argument',
          );
        }
        if (knownSnapshot.value.length > BENCH_REGISTRY_MAX_RESTORE_BENCHES) {
          return registryFailure(
            BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
            'knownProjectKeys exceeds the maximum supported size',
            { field: 'knownProjectKeys', max: BENCH_REGISTRY_MAX_RESTORE_BENCHES },
            'invalid-argument',
          );
        }
        const known = new Set();
        for (let index = 0; index < knownSnapshot.value.length; index += 1) {
          const key = knownSnapshot.value[index];
          const failure = benchProjectKeyFailure(key);
          if (failure !== null) {
            return registryFailure(
              BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
              'knownProjectKeys contains an invalid project key',
              { field: 'knownProjectKeys', index, cause: failure.reason ?? failure.code ?? 'invalid-project-key' },
              'invalid-project-key',
            );
          }
          known.add(key);
        }

        const state = await this.#readState();
        if (!state.ok) return state.failure;
        const document = state.document;
        const revisionCheck = compareExpectedRevision(expectedRevision, document.revision);
        if (!revisionCheck.ok) return revisionCheck;
        const orphanKeys = Object.keys(document.projects)
          .filter((key) => !known.has(key))
          .sort(compareStrings);
        if (orphanKeys.length === 0) {
          return Object.freeze({
            ok: true,
            revision: document.revision,
            removedProjectKeys: Object.freeze([]),
            releasedBenches: Object.freeze([]),
          });
        }
        const released = [];
        for (const projectKey of orphanKeys) {
          const bucket = document.projects[projectKey];
          for (const benchId of Object.keys(bucket).sort(compareStrings)) {
            released.push(freezeClone(bucket[benchId]));
          }
        }
        const nextDocumentRevision = nextRevision(document.revision);
        if (!nextDocumentRevision.ok) return nextDocumentRevision;
        for (const projectKey of orphanKeys) delete document.projects[projectKey];
        document.revision = nextDocumentRevision.revision;

        const committed = await this.#writeDocument(document, { exists: state.exists, rawText: state.rawText });
        if (!committed.ok) return committed.failure;
        return Object.freeze({
          ok: true,
          revision: document.revision,
          removedProjectKeys: Object.freeze(orphanKeys),
          releasedBenches: Object.freeze(released),
        });
      } catch {
        return registryFailure(BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench registry transaction failed', {}, 'transaction-failed');
      }
    });
  }
}

/** 组合根工厂：必须显式提供 `path`（完整文件路径），无隐式默认根目录。 */
export function createBenchRegistry(options = {}) {
  if (!isPlainRecord(options)) throw new TypeError('bench registry options must be a plain object');
  if (!Object.hasOwn(options, 'path')) throw new TypeError('bench registry path is required');
  return new BenchRegistry(options);
}

export default BenchRegistry;
