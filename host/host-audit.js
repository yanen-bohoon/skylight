import { createHash } from 'node:crypto';
import { ACTION_NAMES } from './protocol.js';
import { DEFAULT_PROJECT_KEY, resolveProjectKey } from './project-scope.js';
import { originForChannel } from './session-origin.js';

/**
 * 主机级审计（契约 §3.7 布局 + §6「审计存储（M12）/ 审计字段 / 三者关系 / 守卫」）。
 *
 * 与 `ssh/ssh-audit.json` 分工写死：那份只记 SSH 域事件（认证、主机密钥、档案、
 * 密钥轮换），形状不动、不镜像；这里只记**主机级**事件——会话打开/关闭/改名、
 * agent 写入、烧录、退出主机与守卫命中。两者不重叠，所以本模块对 `ssh/*` 的域事件
 * 一律拒绝，而不是"顺手也记一份"。
 *
 * 契约里最容易被实现漂移的两条：
 *  - `actor` 与 `clientKind` 是两件事。`actor` 就是对外的 `openedBy`，只能由 channel
 *    经 `originForChannel` 推出；`clientKind` 是来源细分。于是 CLI 打开的是
 *    `actor:'agent'` + `clientKind:'cli'`，不存在第二套 ai/agent 词汇。
 *  - 审计是"事后才读"的东西：token、密码、串口数据、整条 SSH 命令都不许进文件。
 *    这里按**键名 + 形状**挡（见 `sanitizeDetails`），不指望每个调用方自己记得脱敏。
 *
 * L3：只 import L0。
 */

export const HOST_AUDIT_FILENAME = 'host-audit.json';

/** §6：环形保留最近 2000 条。 */
export const HOST_AUDIT_RING_SIZE = 2000;

/** §6 审计字段，顺序即文档表的顺序。 */
export const HOST_AUDIT_FIELDS = Object.freeze([
  'at',
  'actor',
  'clientKind',
  'clientPid',
  'clientName',
  'sessionId',
  'sessionType',
  'project',
  'action',
  'outcome',
  'code',
  'details',
]);

/**
 * 哪些动作要落一条主机级审计（§6 逐项：打开/关闭/改名/agent 写入/烧录/退出主机 + 守卫命中）。
 *
 * 动作名字**不**在这里抄字面量——G4 规定动作名只来自 `protocol.js`。这里只说"哪一族、
 * 哪几个动词"，运行期到冻结表里按 `域.动词` 找；找不到就在启动期炸（动作改名而审计
 * 没跟 = 悄悄漏记，宁可当场失败）。
 */
const AUDITED_VERBS = Object.freeze({
  host: Object.freeze(['shutdown']),
  sessions: Object.freeze(['close', 'rename']),
  serial: Object.freeze(['open', 'write', 'flash']),
  ssh: Object.freeze(['open', 'write', 'exec']),
});

function auditedActions() {
  const frozen = Object.values(ACTION_NAMES).flat();
  const names = [];
  for (const [domain, verbs] of Object.entries(AUDITED_VERBS)) {
    for (const verb of verbs) {
      const wanted = `${domain}.${verb}`;
      const name = frozen.find((candidate) => candidate === wanted);
      if (name === undefined) throw new Error(`host-audit: ${wanted} is not in the frozen action table`);
      names.push(name);
    }
  }
  return Object.freeze(names);
}

export const HOST_AUDIT_ACTIONS = auditedActions();

/** §3.8 的 client.kind → channel；`originForChannel` 是 openedBy 的唯一实现。 */
const CHANNEL_BY_CLIENT_KIND = Object.freeze({ shell: 'panel', mcp: 'tool', cli: 'cli' });

const CLIENT_KINDS = Object.freeze(Object.keys(CHANNEL_BY_CLIENT_KIND));
const SESSION_TYPES = Object.freeze(['serial', 'ssh']);
const OUTCOMES = Object.freeze(['succeeded', 'failed', 'blocked', 'abandoned']);
const DOCUMENT_VERSION = 1;

const MAX_CLIENT_NAME = 128;
const MAX_SESSION_ID = 200;
const MAX_CODE = 128;
const MAX_TEXT = 256;
const MAX_DETAIL_KEYS = 16;
const MAX_DETAIL_DEPTH = 2;
const MAX_DETAIL_ARRAY = 32;

/**
 * 不许进审计的键：凭据与内容本身。命中就整键丢弃（不写 `[redacted]` 占位——键的
 * 存在本身就是调用方要记录机密这件事）。`command` 单列，由下面的摘要规则处理。
 */
const FORBIDDEN_DETAIL_KEY = /token|passw|secret|credential|payload|content|data|output|stdout|stderr|text|key(?:blob|material)?$/iu;

/** 摘要只在"倒出来比命令本身小"时才用：再短就原样留，摘要是给长命令用的。 */
const COMMAND_DIGEST_MIN_CHARS = 32;

const HOST_AUDIT_ERROR_CODE = 'host/validation-failed';

/** 审计错误：`host/` 族（§4.6），写盘失败不改变已经发生的动作。 */
export class HostAuditError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'HostAuditError';
    this.code = code;
    this.details = details;
  }
}

function invalid(message) {
  return new HostAuditError(HOST_AUDIT_ERROR_CODE, message);
}

/**
 * `client.kind` → 审计 `actor`。CLI 客户端是 `actor:'agent'` + `clientKind:'cli'`。
 *
 * @param {string} clientKind
 * @returns {'human' | 'agent'}
 */
export function auditActorFor(clientKind) {
  const channel = CHANNEL_BY_CLIENT_KIND[clientKind];
  if (channel === undefined) throw invalid(`unknown clientKind ${String(clientKind)}`);
  return originForChannel(channel) === 'ai' ? 'agent' : 'human';
}

/**
 * 命中的 SSH 命令摘要：长度 + sha256 前 12 位。带长度是有意的——审计要能分清
 * 两条同前缀的命令，而哈希本身看不出长短。
 *
 * @param {string} command
 * @returns {string}
 */
export function hostAuditCommandDigest(command) {
  const text = typeof command === 'string' ? command : '';
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)}`;
}

function boundedText(value, max, name) {
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const text = value.trim();
  if (text.length === 0) throw invalid(`${name} must be a non-empty string`);
  return text.length <= max ? text : text.slice(0, max);
}

function normalizeClient(client) {
  if (client === null || typeof client !== 'object' || Array.isArray(client)) {
    throw invalid('audit client must be an object');
  }
  const { kind, pid, name } = client;
  if (!CLIENT_KINDS.includes(kind)) throw invalid(`client.kind must be one of ${CLIENT_KINDS.join(', ')}`);
  if (!Number.isInteger(pid) || pid < 1) throw invalid('client.pid must be a positive integer');
  const normalized = { kind, pid };
  if (typeof name === 'string' && name.trim() !== '') normalized.name = boundedText(name, MAX_CLIENT_NAME, 'client.name');
  return normalized;
}

function normalizeEntry(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('audit entry must be an object');
  }
  const action = boundedText(input.action, MAX_TEXT, 'action');
  // SSH 域事件归 ssh-audit.json：两份审计不重叠（§6 明令）。
  if (action.startsWith('ssh/')) {
    throw invalid(`${action} belongs to ssh-audit.json, not host-audit.json`);
  }
  if (!HOST_AUDIT_ACTIONS.includes(action)) throw invalid(`unknown host audit action ${action}`);
  if (!SESSION_TYPES.includes(input.sessionType)) {
    throw invalid(`sessionType must be one of ${SESSION_TYPES.join(', ')}`);
  }
  if (!OUTCOMES.includes(input.outcome)) throw invalid(`outcome must be one of ${OUTCOMES.join(', ')}`);
  let project;
  try {
    project = resolveProjectKey(input.project, DEFAULT_PROJECT_KEY);
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : 'project is invalid');
  }
  return {
    client: normalizeClient(input.client),
    sessionId: boundedText(input.sessionId, MAX_SESSION_ID, 'sessionId'),
    sessionType: input.sessionType,
    project,
    action,
    outcome: input.outcome,
    // code / details 是必写的两个键、可选的值：审计的用处正是"这条为什么失败/被拦"，
    // 缺省写成 null / {} 才能与"旧版本没记"区分开。
    code: input.code === undefined || input.code === null
      ? null
      : boundedText(input.code, MAX_CODE, 'code'),
    details: input.details === undefined || input.details === null ? {} : input.details,
  };
}

/**
 * 只留"事后看得懂、又不会把机密倒出来"的部分：标量原样（脱敏 SSH 命令），命令换成
 * 摘要，内容/凭据类键整键丢弃，数组按长度截断。深度有上限，免得 details 变成一份文件。
 */
function sanitizeDetails(details, depth = 0) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) {
    throw invalid('audit details must be an object');
  }
  if (depth > MAX_DETAIL_DEPTH) return null;
  const out = {};
  let kept = 0;
  for (const [key, value] of Object.entries(details)) {
    if (kept >= MAX_DETAIL_KEYS) break;
    if (value === undefined || value === null) continue;
    if (typeof key !== 'string' || key.length === 0 || key.length > 64) continue;
    if (key === 'command') {
      const command = typeof value === 'string' ? value : '';
      if (command.length < 1) continue;
      out.commandChars = command.length;
      if (command.length > COMMAND_DIGEST_MIN_CHARS) out.commandDigest = hostAuditCommandDigest(command);
      else out.command = command;
      continue;
    }
    if (FORBIDDEN_DETAIL_KEY.test(key)) continue;
    if (Array.isArray(value)) {
      const keptItems = value
        .filter((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
        .slice(0, MAX_DETAIL_ARRAY);
      if (keptItems.length > 0) {
        out[key] = keptItems;
        kept += 1;
      }
      continue;
    }
    if (typeof value === 'object') {
      const nested = sanitizeDetails(value, depth + 1);
      if (nested !== null && Object.keys(nested).length > 0) {
        out[key] = nested;
        kept += 1;
      }
      continue;
    }
    out[key] = value;
    kept += 1;
  }
  return out;
}

/** 组装一行：键集就是 §6 的 12 个（只有 clientName 可能整键缺席）。 */
function buildEntry(entry, now) {
  const actor = auditActorFor(entry.client.kind);
  const details = sanitizeDetails(entry.details ?? {});
  return {
    at: now,
    actor,
    clientKind: entry.client.kind,
    clientPid: entry.client.pid,
    ...entry.client.name === undefined ? {} : { clientName: entry.client.name },
    sessionId: entry.sessionId,
    sessionType: entry.sessionType,
    project: entry.project,
    action: entry.action,
    outcome: entry.outcome,
    code: entry.code,
    details,
  };
}

function emptyDocument() {
  return { version: DOCUMENT_VERSION, entries: [] };
}

function assertDocumentShape(document) {
  if (document.version !== DOCUMENT_VERSION || !Array.isArray(document.entries)) {
    throw new HostAuditError('host/audit-corrupt', 'Host audit storage is corrupt');
  }
  return { version: DOCUMENT_VERSION, entries: document.entries.slice(-HOST_AUDIT_RING_SIZE) };
}

/**
 * `host-audit.json` 的读写层。存储由组合根注入（`new JsonFileDocumentStore(...)`，
 * 0600 + 原子写都在那里），append 在进程内串行，免得两次动作互相覆盖。
 */
export class HostAuditLog {
  #documents;
  #now;
  #queue = Promise.resolve();

  /**
   * @param {{
   *   documentStore: { read: () => Promise<object | undefined>, write: (value: object) => Promise<void> },
   *   now?: () => number,
   * }} options
   */
  constructor({ documentStore, now = Date.now } = {}) {
    if (documentStore === null || typeof documentStore !== 'object'
      || typeof documentStore.read !== 'function' || typeof documentStore.write !== 'function') {
      throw new TypeError('HostAuditLog requires a documentStore with read() and write()');
    }
    if (typeof now !== 'function') throw new TypeError('HostAuditLog now must be a function');
    this.#documents = documentStore;
    this.#now = now;
  }

  async #load() {
    let document;
    try {
      document = await this.#documents.read();
    } catch {
      throw new HostAuditError('host/audit-unavailable', 'Host audit storage is unavailable');
    }
    return document === undefined ? emptyDocument() : assertDocumentShape(document);
  }

  /**
   * 追加一行主机级审计，返回落盘的那一行。
   *
   * @param {{ client: {kind: string, pid: number, name?: string}, sessionId: string,
   *   sessionType: 'serial' | 'ssh', project?: string, action: string,
   *   outcome: 'succeeded' | 'failed' | 'blocked' | 'abandoned',
   *   code?: string, details?: object }} input
   * @returns {Promise<object>}
   */
  async record(input) {
    // 参数校验在入队前完成：写错的调用拿到的错误码与"写盘失败"分开。
    const entry = buildEntry(normalizeEntry(input), this.#now());
    const operation = async () => {
      const document = await this.#load();
      document.entries.push(entry);
      // 环形：只留最近 2000 条，挤掉最旧那头。
      if (document.entries.length > HOST_AUDIT_RING_SIZE) {
        document.entries.splice(0, document.entries.length - HOST_AUDIT_RING_SIZE);
      }
      try {
        await this.#documents.write(document);
      } catch {
        throw new HostAuditError('host/audit-unavailable', 'Host audit storage is unavailable');
      }
      return { ...entry };
    };
    this.#queue = this.#queue.then(operation, operation);
    return this.#queue;
  }

  /**
   * 尽力而为的追加：审计写失败不能把一次已经发生的动作变成失败。
   *
   * @param {object} input 同 `record`
   * @returns {Promise<object | null>} 写成功的那一行，否则 `null`
   */
  async recordBestEffort(input) {
    try {
      return await this.record(input);
    } catch {
      return null;
    }
  }
}
