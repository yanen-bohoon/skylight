import { createHash } from 'node:crypto';
import { ACTION_NAMES } from './protocol.js';
import { DEVICE_READ_ACTION_NAMES } from './device-read-actions.js';
import { DEBUG_ACTION_LIST } from './debug-tools-contract.js';
import { LOGIC_AUDIT_ACTION_LIST, LOGIC_AUDIT_DETAIL_KEYS } from './logic-contract.js';
import { POWER_ACTION_LIST } from './power-contract.js';
import { BENCH_AUDIT_ACTION_LIST } from './bench-audit-actions.js';
import { resolveProjectKey } from './project-scope.js';
import { originForChannel } from './session-origin.js';
import { normalizeEvidenceRef } from './devsession-contract.js';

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
 *    `details` 因此是**白名单**（`HOST_AUDIT_DETAIL_KEYS`），不是"列举敏感键"的黑名单：
 *    前者漏记一条，后者漏一次机密。SSH 命令无论长短都只留「长度 + 摘要」。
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

/**
 * 批次 1A：Host 内部动作（`devices.*` / `runs.*`）的审计词汇。
 *
 * 它们不在 `protocol.js` 的 41 个公开动作里，也不对 MCP 公开；单独一张表是为了让
 * `HOST_AUDIT_ACTIONS`（公开动作词汇，测试按 §4.4 冻结）保持原样。`record()` 接受
 * 两张表的并集。
 *
 * 阶段 4（item 104）：`devices.list` / `devices.state` 是壳只读入口，读也要留审计
 * （谁 / 项目 / 设备 / 时间）。它们仍不是公开动作，也不经 MCP/CLI。
 */
export const INTERNAL_AUDIT_ACTIONS = Object.freeze([
  'runs.create',
  DEVICE_READ_ACTION_NAMES.LIST,
  DEVICE_READ_ACTION_NAMES.STATE,
  // v2.0 五工具：调试动作也要可追溯（尤其是触碰硬件前被拒绝的 reset/capture）。
  ...DEBUG_ACTION_LIST,
  // item 326 optional logic analyzer actions.
  ...LOGIC_AUDIT_ACTION_LIST,
  // item 321：可选低功耗分析仪工具动作（写命令逐条落主机持久审计）。
  ...POWER_ACTION_LIST,
  // item 346 P3: read-only bench inventory tool audit.
  ...BENCH_AUDIT_ACTION_LIST,
]);

/** PR-1b 接管冲突拦截涉及的其余控制类公开动作（不改动冻结的 HOST_AUDIT_ACTIONS 导出表）。 */
const TAKEOVER_CONTROL_AUDIT_ACTIONS = Object.freeze([
  ACTION_NAMES.SESSIONS[5],
  ACTION_NAMES.SSH[6],
  ACTION_NAMES.SSH[7],
]);

export const SHELL_REJECTION_AUDIT = 'shell-rejected';
const ALL_AUDIT_ACTIONS = Object.freeze([
  SHELL_REJECTION_AUDIT,
  'shell-emergency-stop',
  ...HOST_AUDIT_ACTIONS,
  ...INTERNAL_AUDIT_ACTIONS,
  ...TAKEOVER_CONTROL_AUDIT_ACTIONS,
]);

/** §3.8 的 client.kind → channel；`originForChannel` 是 openedBy 的唯一实现。 */
const CHANNEL_BY_CLIENT_KIND = Object.freeze({ shell: 'panel', mcp: 'tool', cli: 'cli' });

const CLIENT_KINDS = Object.freeze(Object.keys(CHANNEL_BY_CLIENT_KIND));
/**
 * 审计对象的种类。`device` 是批次 1A 追加的：设备/运行行没有串口或 SSH 会话，
 * `sessionId` 字段承载 runId（字段名沿用，不新增顶层字段）。
 */
const SESSION_TYPES = Object.freeze(['serial', 'ssh', 'device', 'logic', 'power', 'bench']);
const OUTCOMES = Object.freeze(['succeeded', 'failed', 'blocked', 'abandoned']);
const DOCUMENT_VERSION = 1;

const MAX_CLIENT_NAME = 128;
const MAX_SESSION_ID = 200;
const MAX_CODE = 128;
const MAX_TEXT = 256;
const MAX_DETAIL_TEXT = 256;

/**
 * `details` 的**白名单**：只收契约真正点名要的那几样。
 *
 * §6 守卫行要求「规则名、命中命令摘要、`actor`」——`rule` / `usage` 是规则名与用途，
 * `command` 进来后只会被换成摘要；`bytesWritten` / `port` / `reason` 是分项统计与原因，
 * 不含内容。名单之外的键**一律丢弃**，不论它看起来像不像机密。
 *
 * 这里刻意不是黑名单：评审实测 `passphrase`（不含 `password` 的字面）与 `identityFile`
 * （不以 `key` 结尾）从"枚举敏感键名"的缝里漏了明文口令与私钥路径。白名单的失败方向
 * 是"少记了一条"，黑名单的失败方向是"漏了一次机密"——审计这种事后才读的东西只能选前者。
 */
export const HOST_AUDIT_DETAIL_KEYS = Object.freeze(['rule', 'usage', 'command', 'bytesWritten', 'port', 'reason']);

/**
 * 批次 1A：内部设备/运行动作追加的 `details` 白名单。
 *
 * 只对 `INTERNAL_AUDIT_ACTIONS` 生效：公开动作的 `details` 仍是上面那 6 个键，
 * 既有格式与脱敏口径不变。`binding` 是绑定状态字符串，设备/运行 id 都是不透明标识，
 * 不含路径或内容。
 */
export const INTERNAL_AUDIT_DETAIL_KEYS = Object.freeze(['deviceId', 'endpointId', 'runId', 'binding']);
/** v2.0 五工具的审计明细键：只放不透明 id、核号、阶段与原因，不放参数值/数据内容。 */
export const DEBUG_AUDIT_DETAIL_KEYS = Object.freeze([
  'snapshotId', 'stopId', 'core', 'stage', 'requestId', 'grantId', 'grantResult', 'elfRef', 'resetType', 'operationId',
  'executed', 'driverSubmitted', 'receiptOutcome', 'cleanupStatus', 'cleanupClosed', 'cleanupReason', 'cleanupTimedOut',
  'isolated', 'restartRequired',
]);

/**
 * 第二阶段烧录四轴审计明细键：flashId、固件/源 ELF 摘要与四轴结论（不含宿主路径）。
 * 只对 `serial.flash` 生效；公开动作的 `HOST_AUDIT_DETAIL_KEYS` 仍是 §6 那 6 个键。
 */
/** item 321 power audit detail whitelist: scalar command/reason/measurement facts only. */
export const POWER_AUDIT_DETAIL_KEYS = Object.freeze([
  'powerCommand', 'reason', 'status', 'rateHz', 'voltageV', 'voltageRaw', 'outcome', 'executed',
  'deviceRef', 'revision', 'leaseId',
]);

/** item 346 P3 bench read audit detail whitelist: no paths, hardware serials or tokens. */
export const BENCH_AUDIT_DETAIL_KEYS = Object.freeze([
  'event', 'generation', 'benchCount', 'candidateCount', 'reason',
]);

export const FLASH_AUDIT_DETAIL_KEYS = Object.freeze([
  'flashId', 'firmwareSha256', 'sourceElfSha256', 'executed', 'exitCode', 'verification', 'device', 'outcome',
  'grantId', 'grantResult',
]);

/** 某个动作能写的 `details` 键：公开动作只有 §6 那 6 个，内部动作再并上批次 1 的 4 个。 */
function detailKeysFor(action) {
  if (BENCH_AUDIT_ACTION_LIST.includes(action)) {
    return [...HOST_AUDIT_DETAIL_KEYS, ...BENCH_AUDIT_DETAIL_KEYS];
  }
  if (LOGIC_AUDIT_ACTION_LIST.includes(action)) {
    return [...LOGIC_AUDIT_DETAIL_KEYS];
  }
  if (POWER_ACTION_LIST.includes(action)) {
    return [...HOST_AUDIT_DETAIL_KEYS, ...POWER_AUDIT_DETAIL_KEYS];
  }
  if (DEBUG_ACTION_LIST.includes(action)) {
    return [...HOST_AUDIT_DETAIL_KEYS, ...INTERNAL_AUDIT_DETAIL_KEYS, ...DEBUG_AUDIT_DETAIL_KEYS];
  }
  if (action === ACTION_NAMES.SERIAL[4]) {
    return [...HOST_AUDIT_DETAIL_KEYS, ...FLASH_AUDIT_DETAIL_KEYS, 'evidenceRefs'];
  }
  const base = INTERNAL_AUDIT_ACTIONS.includes(action)
    ? [...HOST_AUDIT_DETAIL_KEYS, ...INTERNAL_AUDIT_DETAIL_KEYS]
    : HOST_AUDIT_DETAIL_KEYS;
  return [...base, 'evidenceRefs'];
}

/**
 * 审计存储错误：**内部错误，没有 `code`**。
 *
 * §4.6 的 host 码表是冻结的，写盘失败不在表里，所以它不能带码——带了就等于给 `/rpc`
 * 信封开了一个表外的口子。动作层必须捕获它并只记日志：写盘失败不改变已经发生的动作，
 * 绝不把它放进 `/rpc` 信封。
 */
export class HostAuditError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'HostAuditError';
    this.details = details;
  }
}

/** 审计入参非法是程序员错误，不是契约错误码：抛 `TypeError`，不带 `code`。 */
function invalid(message) {
  return new TypeError(message);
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
  if (!ALL_AUDIT_ACTIONS.includes(action)) throw invalid(`unknown host audit action ${action}`);
  if (!SESSION_TYPES.includes(input.sessionType)) {
    throw invalid(`sessionType must be one of ${SESSION_TYPES.join(', ')}`);
  }
  if (!OUTCOMES.includes(input.outcome)) throw invalid(`outcome must be one of ${OUTCOMES.join(', ')}`);
  let project;
  try {
    project = resolveProjectKey(input.project);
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
 * 按白名单组装 `details`。名单外的键整键丢弃（不写占位符）；`command` 无论长短都只留
 * 「长度 + 摘要」，所以明文的完整 SSH 命令没有任何一条路径能进文件。
 *
 * 嵌套对象与数组也不再递归：白名单里全是标量，深处的东西没有一条能让它进文件的路。
 */
function sanitizeDetails(details, keys = HOST_AUDIT_DETAIL_KEYS) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) {
    throw invalid('audit details must be an object');
  }
  const out = {};
  for (const key of keys) {
    const value = details[key];
    if (value === undefined || value === null) continue;
    if (key === 'evidenceRefs') {
      if (!Array.isArray(value)) continue;
      const refs = value.map((ref) => normalizeEvidenceRef(ref)).filter((ref) => ref !== null).slice(0, 4);
      if (refs.length > 0) out.evidenceRefs = refs;
      continue;
    }
    if (key === 'command') {
      const command = typeof value === 'string' ? value : '';
      if (command.length === 0) continue;
      out.commandChars = command.length;
      out.commandDigest = hostAuditCommandDigest(command);
      continue;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (text.length > 0) out[key] = text.length <= MAX_DETAIL_TEXT ? text : text.slice(0, MAX_DETAIL_TEXT);
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    }
    // 四轴里的 executed 等布尔字段只允许出现在烧录/调试白名单键上；其余键仍只收字符串/数字。
    if (typeof value === 'boolean' && (FLASH_AUDIT_DETAIL_KEYS.includes(key)
      || DEBUG_AUDIT_DETAIL_KEYS.includes(key)
      || LOGIC_AUDIT_DETAIL_KEYS.includes(key)
      || POWER_AUDIT_DETAIL_KEYS.includes(key))) {
      out[key] = value;
    }
  }
  return out;
}

/** 组装一行：键集就是 §6 的 12 个（只有 clientName 可能整键缺席）。 */
function buildEntry(entry, now) {
  const actor = auditActorFor(entry.client.kind);
  const details = sanitizeDetails(entry.details ?? {}, detailKeysFor(entry.action));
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
    throw new HostAuditError('Host audit storage is corrupt');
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
      throw new HostAuditError('Host audit storage is unavailable');
    }
    return document === undefined ? emptyDocument() : assertDocumentShape(document);
  }

  /**
   * 追加一行主机级审计，返回落盘的那一行。
   *
   * @param {{ client: {kind: string, pid: number, name?: string}, sessionId: string,
   *   sessionType: 'serial' | 'ssh' | 'device', project?: string, action: string,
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
        throw new HostAuditError('Host audit storage is unavailable');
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
  /**
   * G4：高影响操作执行前的可持久化探针（不追加行、不改内容）。
   * 读取并回写当前文档；任何读写失败都抛 `HostAuditError`，调用方必须拒绝高影响操作。
   */
  async ensureWritable() {
    const operation = async () => {
      const document = await this.#load();
      try {
        await this.#documents.write(document);
      } catch {
        throw new HostAuditError('Host audit storage is unavailable');
      }
      return true;
    };
    this.#queue = this.#queue.then(operation, operation);
    return this.#queue;
  }

  async recordBestEffort(input) {
    try {
      return await this.record(input);
    } catch {
      return null;
    }
  }
}
