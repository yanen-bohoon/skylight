/**
 * 明窗持久会话与连接轮次（核心状态机，PR-1）。
 *
 * 产品定案（B、A）：
 *  -「项目 + 可信对象」唯一的是**对象归属与默认会话**，不限制主题会话数量；
 *  - 每个主题会话有自己的稳定 `devSessionId` 与独立轮次序列，默认会话是该对象的隐式默认主题；
 *  - 连接建立后其归属的主题会话固定不变；无主题新连接只续默认会话；
 *  - 摘要（会话/轮次/事件/缺口）默认永久保留；原始日志裁剪只往轮次追加 gap 标记，绝不删除摘要；
 *  - Host 重启把未结束（active）轮次标成 `interrupted`，历史与归档仍可读，不恢复控制权。
 *
 * 落盘格式：`<storageRoot>/persistent-sessions.json`（版本 2 快照，临时文件 + fsync + 原子 rename，
 * 失败绝不 unlink 唯一有效旧快照）+ 同目录 `.journal` 增量日志（串行写锁内整行含换行写入并 fsync
 * 后才发布序号/内存/成功回包；写失败立即冻结库拒绝同进程盲重试；重启按连续记录重放、仅隔离
 * 可证未提交尾部并按稳定操作键去重；达到阈值/compact 时原子压缩为新快照）。
 * 旧版（v1，无主题字段）加载时幂等迁移：保留原 devSessionId 与全部轮次/事件，不自动合并到同一对象，
 * 同对象第一条成为默认会话，其余保留为独立旧主题会话。
 *
 * L3：只 import L0–L3（project-scope / port-catalog）与 Node 标准库。
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { entryVisible } from './project-scope.js';
import { isStrongPortIdentity, normalizeRequestedIdentity } from './port-catalog.js';
import { targetDeviceIdProblem } from './devsession-contract.js';

export const PERSISTENT_SESSIONS_VERSION = 2;

const ROLES = Object.freeze(['serial', 'ssh', 'debug', 'flash', 'observe']);

/** 热路径 / IPC 有界列表：卡片只回最近 N 条轮次 id 与最近 M 条缺口，完整历史走分页查询。 */
export const CARD_RUN_ID_LIMIT = 100;
export const CARD_GAP_LIMIT = 50;
export const CARD_OPERATOR_LIMIT = 20;
export const CARD_OPERATION_LIMIT = 20;
const CARD_ROUND_LIMIT = 100;

/** 增量日志：每次变更只追加一条单轮/单事件 delta，不再同步重写全库。 */
const JOURNAL_VERSION = 1;
const SNAPSHOT_RENAME_ATTEMPTS = 3;
const SNAPSHOT_RENAME_RETRY_MS = 10;
const DEFAULT_COMPACT_THRESHOLD_BYTES = 64 * 1024 * 1024;

/**
 * ADV-006 容量可观测预算（预期运行周期口径：item 201 量化 10 万 / 100 万次操作）：
 *  - 启动时调用方按默认值计算预警/严重阈值；snapshot 上限 512 MiB 是 Node 单字符串天花板。
 *  - 10 万显式操作实测：state 显式快照约 62.6 MiB / 索引约 24.4 MiB；open/end 显式快照
 *    约 119 MiB / 索引约 26.8 MiB（均低于 warn 阈值）。100 万 state 隐式快照约 336 MiB，
 *    跨过 snapshot warn (256 MiB) 但未到 critical (384 MiB)，压缩/重启均低于 30s 预算。
 *  - 幂等索引预算 64 MiB（item 201 约定）：仅在实测超过该预算时才收敛索引保留策略；
 *    当前 10 万显式操作实测低于 warn/critical，不预先裁剪。
 *  - journal warn 取 compactThreshold 的 75%，critical 取 compactThreshold（默认 64 MiB 自动压缩）。
 */
export const PERSISTENT_CAPACITY_BUDGET = Object.freeze({
  expectedRuntimeCycleOperations: 100_000,
  snapshotCeilingBytes: 512 * 1024 * 1024,
  snapshotWarnBytes: 256 * 1024 * 1024,
  snapshotCriticalBytes: 384 * 1024 * 1024,
  operationIndexWarnBytes: 48 * 1024 * 1024,
  operationIndexCriticalBytes: 64 * 1024 * 1024,
  journalWarnRatio: 0.75,
});

function normalizeCapacityBudget(custom) {
  if (custom === null || custom === undefined) return PERSISTENT_CAPACITY_BUDGET;
  if (typeof custom !== 'object' || Array.isArray(custom)) {
    throw new TypeError('capacityBudget must be an object');
  }
  const budget = { ...PERSISTENT_CAPACITY_BUDGET, ...custom };
  for (const name of [
    'expectedRuntimeCycleOperations',
    'snapshotCeilingBytes',
    'snapshotWarnBytes',
    'snapshotCriticalBytes',
    'operationIndexWarnBytes',
    'operationIndexCriticalBytes',
  ]) {
    if (!Number.isInteger(budget[name]) || budget[name] < 1) {
      throw new TypeError(`capacityBudget.${name} must be a positive integer`);
    }
  }
  if (!Number.isFinite(budget.journalWarnRatio) || budget.journalWarnRatio <= 0 || budget.journalWarnRatio > 1) {
    throw new TypeError('capacityBudget.journalWarnRatio must be in (0, 1]');
  }
  if (budget.snapshotWarnBytes > budget.snapshotCriticalBytes) {
    throw new TypeError('capacityBudget.snapshotWarnBytes must not exceed snapshotCriticalBytes');
  }
  if (budget.operationIndexWarnBytes > budget.operationIndexCriticalBytes) {
    throw new TypeError('capacityBudget.operationIndexWarnBytes must not exceed operationIndexCriticalBytes');
  }
  if (budget.snapshotCriticalBytes > budget.snapshotCeilingBytes) {
    throw new TypeError('capacityBudget.snapshotCriticalBytes must not exceed snapshotCeilingBytes');
  }
  return Object.freeze(budget);
}

function operationIndexRecordOf(operationKey, entry) {
  return Object.freeze({
    key: operationKey,
    seq: Number.isInteger(entry.seq) ? entry.seq : 0,
    t: entry.t,
    devSessionId: typeof entry.devSessionId === 'string' ? entry.devSessionId : null,
    roundId: typeof entry.roundId === 'string'
      ? entry.roundId
      : (typeof entry.round?.roundId === 'string' ? entry.round.roundId : null),
  });
}

function operationIndexRecordBytes(record) {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}

function capacityStatusOf({
  budget,
  compactThresholdBytes,
  snapshotBytes,
  journalBytes,
  operationIndexEntries,
  operationIndexRecordBytes,
  degraded,
  snapshotUncertain = false,
  journalUncertain = false,
}) {
  // 幂等索引字节按快照 operations 紧凑数组口径（记录字节 + 逗号/括号），空索引为 0。
  const operationIndexBytes = operationIndexEntries === 0
    ? 0
    : operationIndexRecordBytes + operationIndexEntries + 1;
  const thresholds = Object.freeze({
    snapshotCeilingBytes: budget.snapshotCeilingBytes,
    snapshotWarnBytes: budget.snapshotWarnBytes,
    snapshotCriticalBytes: budget.snapshotCriticalBytes,
    operationIndexWarnBytes: budget.operationIndexWarnBytes,
    operationIndexCriticalBytes: budget.operationIndexCriticalBytes,
    journalWarnBytes: Math.max(0, Math.floor(compactThresholdBytes * budget.journalWarnRatio)),
    journalCriticalBytes: compactThresholdBytes,
  });
  const warnings = [];
  const addWarning = (metric, level, actualBytes, thresholdBytes, code, extra = {}) => {
    warnings.push(Object.freeze({
      code,
      metric,
      level,
      actualBytes,
      thresholdBytes,
      expectedRuntimeCycleOperations: budget.expectedRuntimeCycleOperations,
      ...extra,
      message: `${metric} ${actualBytes} B 达到${level === 'critical' ? '严重' : '预警'}阈值 ${thresholdBytes} B`
        + `（${code}；预期运行周期 ${budget.expectedRuntimeCycleOperations} 次操作）`,
    }));
  };
  if (snapshotBytes >= thresholds.snapshotCriticalBytes) {
    addWarning('snapshotBytes', 'critical', snapshotBytes, thresholds.snapshotCriticalBytes,
      'persistent-snapshot-capacity-critical');
  } else if (snapshotBytes >= thresholds.snapshotWarnBytes) {
    addWarning('snapshotBytes', 'warning', snapshotBytes, thresholds.snapshotWarnBytes,
      'persistent-snapshot-capacity-warning');
  }
  if (operationIndexEntries > 0) {
    if (operationIndexBytes >= thresholds.operationIndexCriticalBytes) {
      addWarning('operationIndexBytes', 'critical', operationIndexBytes, thresholds.operationIndexCriticalBytes,
        'persistent-operation-index-critical', { entries: operationIndexEntries });
    } else if (operationIndexBytes >= thresholds.operationIndexWarnBytes) {
      addWarning('operationIndexBytes', 'warning', operationIndexBytes, thresholds.operationIndexWarnBytes,
        'persistent-operation-index-warning', { entries: operationIndexEntries });
    }
  }
  if (journalBytes > 0 && journalBytes >= thresholds.journalCriticalBytes) {
    addWarning('journalBytes', 'critical', journalBytes, thresholds.journalCriticalBytes,
      'persistent-journal-capacity-critical');
  } else if (journalBytes > 0 && journalBytes >= thresholds.journalWarnBytes) {
    addWarning('journalBytes', 'warning', journalBytes, thresholds.journalWarnBytes,
      'persistent-journal-capacity-warning');
  }
  // 故障后若未能核实文件实际占用，容量结论不得当作健康值：明确标示不确定并给出 warning。
  const uncertainMetrics = [
    ...snapshotUncertain ? ['snapshotBytes'] : [],
    ...journalUncertain ? ['journalBytes'] : [],
  ];
  if (uncertainMetrics.length > 0) {
    warnings.push(Object.freeze({
      code: 'persistent-capacity-unverified',
      metric: uncertainMetrics.join(','),
      level: 'warning',
      actualBytes: null,
      thresholdBytes: null,
      expectedRuntimeCycleOperations: budget.expectedRuntimeCycleOperations,
      uncertain: true,
      message: `${uncertainMetrics.join(',')} 在写入/压缩故障后无法核实实际文件占用，容量结果不确定`,
    }));
  }
  const level = warnings.some((warning) => warning.level === 'critical')
    ? 'critical'
    : (warnings.length > 0 ? 'warning' : 'ok');
  return Object.freeze({
    level,
    status: level,
    degraded,
    uncertain: uncertainMetrics.length > 0,
    uncertainMetrics: Object.freeze(uncertainMetrics),
    snapshotBytes,
    journalBytes,
    operationIndexEntries,
    operationIndexBytes,
    thresholds,
    expectedRuntimeCycle: Object.freeze({
      operations: budget.expectedRuntimeCycleOperations,
      basis: 'item-201-quantified-100k-1000000-ops',
    }),
    warnings: Object.freeze(warnings),
  });
}

const DEFAULT_FILE_SYSTEM = Object.freeze({
  existsSync,
  mkdirSync,
  readFileSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
  statSync,
});

function normalizeFileSystem(custom) {
  if (custom === null || custom === undefined) return DEFAULT_FILE_SYSTEM;
  if (typeof custom !== 'object') throw new TypeError('fileSystem must be an object');
  const merged = {};
  for (const [name, fallback] of Object.entries(DEFAULT_FILE_SYSTEM)) {
    const candidate = custom[name] === undefined ? fallback : custom[name];
    if (typeof candidate !== 'function') throw new TypeError(`fileSystem.${name} must be a function`);
    merged[name] = candidate;
  }
  return Object.freeze(merged);
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // 非共享内存环境退化为立即重试。
  }
}

const SESSION_META_KEYS = Object.freeze([
  'devSessionId',
  'projectKey',
  'objectKey',
  'topicId',
  'topicName',
  'isDefault',
  'identityKind',
  'identityTrusted',
  'role',
  'targetDeviceId',
  'executionHostId',
  'name',
  'display',
  'createdAt',
  'updatedAt',
  'lastDshSessionId',
  'gapCount',
]);

/** 持久会话领域错误（code 走既有 session/* 族）。 */
export class PersistentSessionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PersistentSessionError';
    this.code = code;
    this.details = details;
  }
}

const PAGINATION_CURSOR_VERSION = 1;
const PAGINATION_CURSOR_SIGNATURE_FIELD = 'sig';
const PAGINATION_CURSOR_KEY_BYTES = 32;
const PAGINATION_CURSOR_SERVER_KEY = randomBytes(PAGINATION_CURSOR_KEY_BYTES);
const PAGINATION_CURSOR_LEGACY_KEY = randomBytes(PAGINATION_CURSOR_KEY_BYTES);

function canonicalCursorValue(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalCursorValue).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalCursorValue(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function cursorSignatureOf(payload, key) {
  return createHmac('sha256', key)
    .update(canonicalCursorValue(payload), 'utf8')
    .digest('base64url');
}

function encodePersistentCursorWithKey(payload, key) {
  const body = { ...payload };
  delete body[PAGINATION_CURSOR_SIGNATURE_FIELD];
  const signed = {
    ...body,
    [PAGINATION_CURSOR_SIGNATURE_FIELD]: cursorSignatureOf(body, key),
  };
  return Buffer.from(JSON.stringify(signed), 'utf8').toString('base64url');
}

function decodePersistentCursorWithKey(cursor, kind, key) {
  const invalid = () => new PersistentSessionError('session/validation-failed', '分页游标无效');
  if (typeof cursor !== 'string' || cursor === '' || cursor.length > 4096) throw invalid();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid();
  const signature = parsed[PAGINATION_CURSOR_SIGNATURE_FIELD];
  if (typeof signature !== 'string' || signature === '') throw invalid();
  const { [PAGINATION_CURSOR_SIGNATURE_FIELD]: _ignored, ...payload } = parsed;
  const expected = Buffer.from(cursorSignatureOf(payload, key), 'base64url');
  let actual;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    throw invalid();
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalid();
  if (payload.v !== PAGINATION_CURSOR_VERSION || payload.k !== kind) throw invalid();
  return payload;
}

/**
 * 持久会话分页游标：不透明 base64url(JSON + 服务端 HMAC 签名)，只由查询返回、原样回传。
 * 会话/主题页用 `(createdAt, devSessionId)` 键集游标；轮次页用 session 内稳定边界轮 id；
 * 时间线事件页用已返回事件偏移。签名绑定 kind、项目、会话、轮次与快照边界，
 * 任何字段改写、越界或跨绑定复用都按 `session/validation-failed` 拒绝。
 * Store 签发/校验使用进程级服务端密钥；导出的 encode 只保留兼容调用形状（使用独立密钥，
 * 不能签发 Store 会接受的游标），decode 同时接受服务端与兼容格式，避免外部代码伪造有效游标。
 */
export function encodePersistentCursor(payload) {
  return encodePersistentCursorWithKey(payload, PAGINATION_CURSOR_LEGACY_KEY);
}

export function decodePersistentCursor(cursor, kind) {
  try {
    return decodePersistentCursorWithKey(cursor, kind, PAGINATION_CURSOR_SERVER_KEY);
  } catch (error) {
    try {
      return decodePersistentCursorWithKey(cursor, kind, PAGINATION_CURSOR_LEGACY_KEY);
    } catch {
      throw error;
    }
  }
}

/**
 * 稳定操作键：仅对可证明属于同一逻辑操作的重试去重。
 *
 *  - 操作键必须绑定项目、轮次与调用身份，跨重试稳定、独立操作可区分；
 *  - 不得仅凭时间戳/内容推断操作键；旧日志/旧快照无可靠操作键时按连续序号逐条回放；
 *  - 新格式统一使用 op2 前缀，旧版从内容推导的 operationKey 不再作为去重依据。
 */
const OPERATION_KEY_SEPARATOR = '\u0000';
const OPERATION_KEY_PREFIX = 'op2';

function operationKeyJoin(...parts) {
  return parts.map((part) => (part === null || part === undefined ? '' : String(part)))
    .join(OPERATION_KEY_SEPARATOR);
}

function isTrustedOperationKey(key) {
  return typeof key === 'string' && key.startsWith(`${OPERATION_KEY_PREFIX}${OPERATION_KEY_SEPARATOR}`);
}

function normalizeOperationId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function callerIdentityKey(caller) {
  if (caller === null || caller === undefined || typeof caller !== 'object') return '';
  return JSON.stringify([
    caller.actor ?? '',
    caller.agent ?? '',
    caller.kind ?? '',
    caller.clientId ?? '',
  ]);
}

function scopedOperationKey(kind, {
  projectKey = '',
  devSessionId = '',
  roundId = '',
  caller = null,
  operationId = null,
  bindings = [],
} = {}) {
  const normalizedId = normalizeOperationId(operationId);
  if (normalizedId === null) return null;
  return operationKeyJoin(
    OPERATION_KEY_PREFIX,
    kind,
    projectKey ?? '',
    devSessionId ?? '',
    roundId ?? '',
    callerIdentityKey(caller),
    normalizedId,
    ...bindings,
  );
}

function openOperationKey({ projectKey, objectKey, topicSessionId, runtimeSessionId, caller = null }) {
  if (typeof runtimeSessionId !== 'string' || runtimeSessionId === '') return null;
  return operationKeyJoin(
    OPERATION_KEY_PREFIX,
    'open',
    projectKey ?? '',
    objectKey ?? '',
    topicSessionId ?? '',
    runtimeSessionId,
    callerIdentityKey(caller),
  );
}

function topicOperationKey({ projectKey, devSessionId, operationId = null }) {
  if (typeof devSessionId !== 'string' || devSessionId === '') return null;
  const normalizedId = normalizeOperationId(operationId);
  if (normalizedId !== null) {
    return operationKeyJoin(OPERATION_KEY_PREFIX, 'topic', projectKey ?? '', devSessionId, normalizedId);
  }
  return operationKeyJoin(OPERATION_KEY_PREFIX, 'topic', projectKey ?? '', devSessionId);
}

function endOperationKey({ projectKey, devSessionId, roundId, reason, generation, caller = null }) {
  if (typeof devSessionId !== 'string' || devSessionId === '' || typeof roundId !== 'string' || roundId === '') {
    return null;
  }
  return operationKeyJoin(
    OPERATION_KEY_PREFIX,
    'end',
    projectKey ?? '',
    devSessionId,
    roundId,
    callerIdentityKey(caller),
    reason ?? '',
    generation ?? '',
  );
}

function gapOperationKey({ projectKey, devSessionId, roundId, gap }) {
  if (typeof devSessionId !== 'string' || devSessionId === '' || typeof roundId !== 'string' || roundId === ''
    || gap === null || typeof gap !== 'object') {
    return null;
  }
  return operationKeyJoin(
    OPERATION_KEY_PREFIX,
    'gap',
    projectKey ?? '',
    devSessionId,
    roundId,
    gap.reason ?? '',
    gap.directoryName ?? '',
    gap.pruneReason ?? '',
  );
}

/**
 * 持久会话文件位置：落在 logsDir 的同级根（真实主机 SKYLIGHT_HOME 根）。
 * 只经 Host 组合根传入已解析的 logs 目录，不在这里另接存储目录。
 */
export function persistentSessionFilePath({ logsDir } = {}) {
  if (typeof logsDir !== 'string' || logsDir.trim() === '') {
    throw new TypeError('persistentSessionFilePath requires logsDir');
  }
  return join(dirname(logsDir), 'persistent-sessions.json');
}

/**
 * 串口对象身份：
 *  - 显式已确认 targetDeviceId 优先（serial-target）；
 *  - 强稳定身份（非 COM、非空）归一后成对象键（serial-stable）；COM 只作定位，不参与身份；
 *  - 身份不明 → 每次打开的独立临时键（ephemeral），不猜测合并、不跨读。
 */
const ESP32S3_TARGET_PATTERN = /^esp32s3:([0-9a-f]{2}(?::[0-9a-f]{2}){5})$/i;
const SERIAL_TARGET_PATTERN = /^(stm32u5a5|arm-cortex-m):([A-Za-z0-9._:-]{1,128})$/i;

/** 已证实逻辑目标身份归一：拒绝定位符形态；profile 前缀小写、MAC/序列号统一大写。 */
function normalizeTrustedTargetDeviceId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || targetDeviceIdProblem(trimmed) !== null) return null;
  const mac = ESP32S3_TARGET_PATTERN.exec(trimmed);
  if (mac !== null) return `esp32s3:${mac[1].toUpperCase()}`;
  const serial = SERIAL_TARGET_PATTERN.exec(trimmed);
  if (serial !== null) return `${serial[1].toLowerCase()}:${serial[2].toUpperCase()}`;
  return trimmed;
}

/**
 * 已证实逻辑目标（targetDeviceId）的对象键：与串口显式 targetDeviceId 共用同一个
 * `serial:target:<target>` 键，Debug/烧录按已证实对象关联到同一持久会话；绝不按
 * 端口/路径/COM 推断。缺可信目标时退化为独立临时键，不猜合并。
 */
export function persistentTargetIdentity({ targetDeviceId = null, role = 'serial' } = {}) {
  const normalized = normalizeTrustedTargetDeviceId(targetDeviceId);
  if (normalized !== null) {
    return {
      identityKind: role === 'serial' ? 'serial-target' : `${role}-target`,
      identityTrusted: true,
      objectKey: `serial:target:${normalized}`,
    };
  }
  return {
    identityKind: 'ephemeral',
    identityTrusted: false,
    objectKey: `temp:${role}:${randomBytes(8).toString('hex')}`,
  };
}

export function persistentDebugIdentity({ targetDeviceId = null } = {}) {
  return persistentTargetIdentity({ targetDeviceId, role: 'debug' });
}

export function persistentFlashIdentity({ targetDeviceId = null } = {}) {
  return persistentTargetIdentity({ targetDeviceId, role: 'flash' });
}

export function persistentSerialIdentity({ stableId = null, targetDeviceId = null } = {}) {
  const explicitTarget = normalizeTrustedTargetDeviceId(targetDeviceId);
  if (explicitTarget !== null) {
    return {
      identityKind: 'serial-target',
      identityTrusted: true,
      objectKey: `serial:target:${explicitTarget}`,
    };
  }
  const normalized = normalizeRequestedIdentity(typeof stableId === 'string' ? stableId : null);
  if (normalized !== null && isStrongPortIdentity(normalized)) {
    return {
      identityKind: 'serial-stable',
      identityTrusted: true,
      objectKey: `serial:stable:${normalized}`,
    };
  }
  return {
    identityKind: 'ephemeral',
    identityTrusted: false,
    objectKey: `temp:serial:${randomBytes(8).toString('hex')}`,
  };
}

/**
 * SSH 对象身份：可信主机身份 + 账号（不含项目键——项目隔离在会话键与 devSessionId 里）。
 * 有已校验 host key 指纹时用指纹绑定主机；缺主机/账号时退化为独立临时键。
 */
export function persistentSshIdentity({ host = '', port = 22, user = '', hostKeyFingerprint = null } = {}) {
  const hostText = typeof host === 'string' ? host.trim().toLowerCase() : '';
  const userText = typeof user === 'string' ? user.trim() : '';
  if (hostText === '' || userText === '') {
    return {
      identityKind: 'ephemeral',
      identityTrusted: false,
      objectKey: `temp:ssh:${randomBytes(8).toString('hex')}`,
    };
  }
  const portNumber = Number.isInteger(port) && port > 0 ? port : 22;
  const fingerprint = typeof hostKeyFingerprint === 'string' && hostKeyFingerprint.trim() !== ''
    ? hostKeyFingerprint.trim()
    : null;
  return {
    identityKind: 'ssh-account',
    identityTrusted: true,
    objectKey: fingerprint === null
      ? `ssh:acct:${userText}@${hostText}:${portNumber}`
      : `ssh:fp:${userText}@${fingerprint}`,
  };
}

/**
 * 旧快照缺失 identityKind 时只按已有显式对象键的形态还原，不把未知对象猜成强身份；
 * 缺失 objectKey / legacy: 键一律标 `legacy`，配合 identityTrusted 默认 false 隔离不明对象。
 */
function legacyIdentityKindOf(objectKey, role, explicitObjectKey) {
  if (!explicitObjectKey || typeof objectKey !== 'string' || objectKey === '') return 'legacy';
  if (objectKey.startsWith('legacy:')) return 'legacy';
  if (objectKey.startsWith('serial:stable:')) return 'serial-stable';
  if (objectKey.startsWith('serial:target:')) return role === 'serial' ? 'serial-target' : `${role}-target`;
  if (objectKey.startsWith('ssh:')) return 'ssh-account';
  if (objectKey.startsWith('temp:')) return 'ephemeral';
  return 'legacy';
}

const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function derivePersistentSessionId(projectKey, objectKey, topicId) {
  const suffix = topicId === 'default' ? 'default' : `topic:${topicId}`;
  return `ps_${sha256Hex(`${projectKey}\u0000${objectKey}\u0000${suffix}`).slice(0, 24)}`;
}

function newRoundId() {
  return `run_${randomBytes(8).toString('hex')}`;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function normalizeArchive(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : null;
  if (sessionId === null) return null;
  return {
    sessionId,
    channelId: typeof raw.channelId === 'string' && raw.channelId !== '' ? raw.channelId : null,
    archiveId: typeof raw.archiveId === 'string' && raw.archiveId !== '' ? raw.archiveId : null,
    directoryName: typeof raw.directoryName === 'string' && raw.directoryName !== '' ? raw.directoryName : null,
  };
}

function eventSourceOf(actor, actorKind, agent) {
  const declared = actorKind === 'device' || actorKind === 'system' ? actorKind : null;
  if (declared !== null) return declared;
  if (actor === 'agent' || (typeof agent === 'string' && agent !== '')) return 'agent';
  if (actor === 'human') return 'human';
  return 'system';
}

function normalizeEvent(raw, index) {
  const actor = raw?.actor === 'human' || raw?.actor === 'agent' ? raw.actor : null;
  const actorKind = typeof raw?.actorKind === 'string' ? raw.actorKind : null;
  const agent = typeof raw?.agent === 'string' && raw.agent !== '' ? raw.agent : null;
  const event = {
    seq: Number.isInteger(raw?.seq) ? raw.seq : index + 1,
    at: Number.isFinite(raw?.at) ? raw.at : 0,
    kind: typeof raw?.kind === 'string' && raw.kind !== '' ? raw.kind : 'event',
    generation: Number.isInteger(raw?.generation) ? raw.generation : 0,
    actor,
    actorKind,
    agent,
    clientId: raw?.clientId ?? null,
    detail: raw?.detail ?? null,
    source: ['agent', 'device', 'system', 'human'].includes(raw?.source)
      ? raw.source
      : eventSourceOf(actor, actorKind, agent),
  };
  if (typeof raw?.pruneReason === 'string') event.pruneReason = raw.pruneReason;
  if (typeof raw?.directoryName === 'string') event.directoryName = raw.directoryName;
  // 独立操作事件：快照压缩/重启回放必须保全操作标识与终态结果，不能只剩 kind/detail。
  if (raw !== null && raw !== undefined && Object.hasOwn(raw, 'operationId')
    && (typeof raw.operationId === 'string' || raw.operationId === null)) {
    event.operationId = raw.operationId;
  }
  if (typeof raw?.operationState === 'string' && raw.operationState !== '') {
    event.operationState = raw.operationState;
  }
  return event;
}

function normalizeOperator(raw, fallbackAt = 0) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const actions = Array.isArray(raw.actions)
    ? raw.actions.filter((item) => typeof item === 'string' && item !== '')
    : (typeof raw.action === 'string' && raw.action !== '' ? [raw.action] : ['open']);
  return {
    actor: raw.actor === 'agent' ? 'agent' : 'human',
    kind: typeof raw.kind === 'string' && raw.kind !== '' ? raw.kind : null,
    agent: typeof raw.agent === 'string' && raw.agent !== '' ? raw.agent : null,
    clientId: raw.clientId ?? null,
    firstAt: Number.isFinite(raw.firstAt) ? raw.firstAt : fallbackAt,
    lastAt: Number.isFinite(raw.lastAt) ? raw.lastAt : fallbackAt,
    actions,
  };
}

function normalizeRound(raw, { session, projectKey, topicId }) {
  const events = Array.isArray(raw?.events)
    ? raw.events.map((event, index) => normalizeEvent(event, index))
    : [];
  const operators = [];
  if (Array.isArray(raw?.operators)) {
    for (const item of raw.operators) {
      const op = normalizeOperator(item, Number.isFinite(raw?.openedAt) ? raw.openedAt : 0);
      if (op === null) continue;
      const duplicate = operators.find((existing) => operatorKey(existing) === operatorKey(op));
      if (duplicate === undefined) operators.push(op);
      else {
        duplicate.actions = [...new Set([...duplicate.actions, ...op.actions])];
        duplicate.lastAt = Math.max(duplicate.lastAt, op.lastAt);
      }
    }
  }
  const gaps = Array.isArray(raw?.gaps)
    ? raw.gaps.filter((gap) => gap !== null && typeof gap === 'object').map((gap) => ({ ...gap }))
    : [];
  const roundId = typeof raw?.roundId === 'string' && raw.roundId !== ''
    ? raw.roundId
    : (typeof raw?.runId === 'string' && raw.runId !== '' ? raw.runId : newRoundId());
  const runtimeSessionId = typeof raw?.runtimeSessionId === 'string' && raw.runtimeSessionId !== ''
    ? raw.runtimeSessionId
    : roundId;
  const role = ROLES.includes(raw?.role) ? raw.role : session.role;
  const maxSeq = events.reduce((acc, event) => Math.max(acc, Number.isInteger(event.seq) ? event.seq : 0), 0);
  const state = ['active', 'closed', 'interrupted'].includes(raw?.state) ? raw.state : 'closed';
  return {
    roundId,
    runId: roundId,
    roundNumber: Number.isInteger(raw?.roundNumber) && raw.roundNumber >= 1 ? raw.roundNumber : null,
    devSessionId: session.devSessionId,
    projectKey,
    topicId,
    channelId: typeof raw?.channelId === 'string' && raw.channelId !== ''
      ? raw.channelId
      : `${runtimeSessionId}:${role}`,
    runtimeSessionId,
    role,
    state,
    openedAt: Number.isFinite(raw?.openedAt) ? raw.openedAt : session.createdAt,
    closedAt: Number.isFinite(raw?.closedAt) ? raw.closedAt : null,
    closeReason: typeof raw?.closeReason === 'string' ? raw.closeReason : null,
    generation: Number.isInteger(raw?.generation) ? raw.generation : 0,
    reconnects: Number.isInteger(raw?.reconnects) ? raw.reconnects : 0,
    disconnectedAt: Number.isFinite(raw?.disconnectedAt) ? raw.disconnectedAt : null,
    everConnected: raw?.everConnected !== false,
    operators,
    events,
    gaps,
    nextSeq: Number.isInteger(raw?.nextSeq) && raw.nextSeq > maxSeq ? raw.nextSeq : maxSeq + 1,
    archive: normalizeArchive(raw?.archive),
    display: raw?.display !== null && typeof raw?.display === 'object' ? { ...raw.display } : {},
  };
}

function normalizeOperationRecord(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = typeof raw.kind === 'string' && raw.kind.trim() !== '' ? raw.kind.trim() : null;
  if (kind === null) return null;
  const actor = raw.actor === 'human' || raw.actor === 'agent' ? raw.actor : null;
  const evidenceRefs = Array.isArray(raw.evidenceRefs)
    ? raw.evidenceRefs.filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item)).map((item) => clone(item))
    : [];
  let detail = null;
  if (raw.detail !== null && raw.detail !== undefined) {
    try { detail = clone(raw.detail); } catch { detail = null; }
  }
  return {
    operationId: typeof raw.operationId === 'string' && raw.operationId.trim() !== '' ? raw.operationId.trim() : null,
    kind,
    role: ROLES.includes(raw.role) ? raw.role : 'flash',
    roundId: typeof raw.roundId === 'string' && raw.roundId !== '' ? raw.roundId : null,
    runtimeSessionId: typeof raw.runtimeSessionId === 'string' && raw.runtimeSessionId !== ''
      ? raw.runtimeSessionId
      : null,
    channelId: typeof raw.channelId === 'string' && raw.channelId !== '' ? raw.channelId : null,
    state: typeof raw.state === 'string' && raw.state.trim() !== '' ? raw.state.trim() : 'unknown',
    at: Number.isFinite(raw.at) ? raw.at : 0,
    actor,
    actorKind: typeof raw.actorKind === 'string' && raw.actorKind !== '' ? raw.actorKind : null,
    agent: typeof raw.agent === 'string' && raw.agent !== '' ? raw.agent : null,
    clientId: raw.clientId ?? null,
    detail,
    evidenceRefs,
  };
}

function operationCountByRoundOf(session) {
  const counts = new Map();
  for (const operation of session.operations ?? []) {
    if (typeof operation.roundId !== 'string' || operation.roundId === '') continue;
    counts.set(operation.roundId, (counts.get(operation.roundId) ?? 0) + 1);
  }
  return counts;
}

function operatorKey(operator) {
  return `${operator.actor ?? ''}\u0000${operator.kind ?? ''}\u0000${operator.agent ?? ''}\u0000${operator.clientId ?? ''}`;
}

function cleanOperatorInput(input) {
  if (input === null || input === undefined || typeof input !== 'object') return null;
  const actor = input.actor === 'agent' ? 'agent' : (input.actor === 'human' ? 'human' : null);
  if (actor === null) return null;
  return {
    actor,
    kind: typeof input.kind === 'string' && input.kind !== '' ? input.kind : null,
    agent: typeof input.agent === 'string' && input.agent !== '' ? input.agent : null,
    clientId: input.clientId ?? null,
  };
}

function addOperator(round, input, actionName, at) {
  const operator = cleanOperatorInput(input);
  if (operator === null) return null;
  const key = operatorKey(operator);
  const existing = round.operators.find((item) => operatorKey(item) === key);
  if (existing === undefined) {
    round.operators.push({
      ...operator,
      firstAt: at,
      lastAt: at,
      actions: [actionName],
    });
  } else {
    existing.lastAt = Math.max(existing.lastAt, at);
    if (!existing.actions.includes(actionName)) existing.actions.push(actionName);
  }
  return operator;
}

function appendEvent(round, {
  kind,
  at,
  generation,
  operator = null,
  detail = null,
  extra = {},
}) {
  const seq = Number.isInteger(round.nextSeq) ? round.nextSeq : 1;
  const actor = operator?.actor ?? null;
  const actorKind = operator?.kind ?? null;
  const agent = operator?.agent ?? null;
  const event = {
    seq,
    at,
    kind,
    generation: Number.isInteger(generation) ? generation : round.generation,
    actor,
    actorKind,
    agent,
    clientId: operator?.clientId ?? null,
    detail: detail ?? null,
    source: eventSourceOf(actor, actorKind, agent),
    ...extra,
  };
  round.events.push(event);
  round.nextSeq = seq + 1;
  return event;
}

export function persistentRoundSummary(round, operationCount = 0) {
  return {
    roundId: round.roundId,
    runId: round.runId,
    roundNumber: Number.isInteger(round.roundNumber) && round.roundNumber >= 1 ? round.roundNumber : 1,
    devSessionId: round.devSessionId,
    projectKey: round.projectKey,
    topicId: round.topicId ?? null,
    channelId: round.channelId,
    runtimeSessionId: round.runtimeSessionId,
    role: round.role,
    sessionType: round.role,
    state: round.state,
    openedAt: round.openedAt,
    closedAt: round.closedAt,
    closeReason: round.closeReason,
    generation: round.generation,
    reconnects: round.reconnects,
    disconnectedAt: round.disconnectedAt,
    eventCount: round.events.length,
    operatorCount: round.operators.length,
    operatorsTruncated: round.operators.length > CARD_OPERATOR_LIMIT,
    operators: round.operators.slice(-CARD_OPERATOR_LIMIT).map((operator) => ({
      actor: operator.actor,
      kind: operator.kind ?? null,
      agent: operator.agent ?? null,
      clientId: operator.clientId ?? null,
      actions: Array.isArray(operator.actions) ? [...operator.actions] : [],
    })),
    archive: round.archive === null ? null : {
      sessionId: round.archive.sessionId,
      channelId: round.archive.channelId ?? null,
      archiveId: round.archive.archiveId ?? null,
    },
    display: round.display !== null && typeof round.display === 'object' ? { ...round.display } : {},
    gaps: round.gaps.map((gap) => ({ ...gap })),
    gapCount: round.gaps.length,
    operationCount: Number.isInteger(operationCount) && operationCount > 0 ? operationCount : 0,
  };
}


/** 快照结构与历史完整性校验：任何畸形/缺件都返回问题（调用方保留原件并降级），绝不静默丢记录。 */
function snapshotDocumentProblem(document, {
  requireV2 = false,
  expectedSeq = null,
  expectedSessionCount = null,
} = {}) {
  const invalid = (reason, message) => ({ reason, message });
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return invalid('snapshot-invalid', '快照根必须是 JSON 对象');
  }
  const { version } = document;
  if (version !== 1 && version !== 2) {
    return invalid('snapshot-invalid', `不支持的快照版本 ${JSON.stringify(version)}`);
  }
  if (requireV2 && version !== PERSISTENT_SESSIONS_VERSION) {
    return invalid('snapshot-invalid', '落盘验真的新快照必须是当前版本');
  }
  if (!Array.isArray(document.sessions)) {
    return invalid('snapshot-invalid', '快照 sessions 必须是数组');
  }
  if (version === 2) {
    if (!Number.isInteger(document.seq) || document.seq < 0) {
      return invalid('snapshot-invalid', 'v2 快照 seq 必须是非负整数');
    }
  } else if (document.seq !== undefined && (!Number.isInteger(document.seq) || document.seq < 0)) {
    return invalid('snapshot-invalid', '旧快照 seq 必须是非负整数');
  }
  if (requireV2 && expectedSeq !== null && document.seq !== expectedSeq) {
    return invalid('snapshot-invalid', '新快照 seq 与内存提交序号不一致');
  }
  if (requireV2 && expectedSessionCount !== null && document.sessions.length !== expectedSessionCount) {
    return invalid('snapshot-invalid', '新快照会话数量与内存不一致');
  }
  if (version === 2 && document.seq > 0 && document.sessions.length === 0) {
    return invalid('snapshot-history-missing', '快照已有提交序号但会话历史为空');
  }
  const seenSessions = new Set();
  const seenRounds = new Set();
  for (const raw of document.sessions) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return invalid('snapshot-invalid', '快照会话条目必须是对象');
    }
    if (typeof raw.devSessionId !== 'string' || raw.devSessionId === '') {
      return invalid('snapshot-invalid', '快照会话缺少 devSessionId');
    }
    if (seenSessions.has(raw.devSessionId)) {
      return invalid('snapshot-invalid', `快照会话重复：${raw.devSessionId}`);
    }
    seenSessions.add(raw.devSessionId);
    if (typeof raw.projectKey !== 'string' || raw.projectKey.trim() === '') {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 缺少 projectKey`);
    }
    const hasTopicFields = typeof raw.topicId === 'string';
    if (!hasTopicFields && version === 2) {
      return invalid('snapshot-invalid', `v2 快照会话 ${raw.devSessionId} 缺少 topicId`);
    }
    if (raw.objectKey !== undefined && (typeof raw.objectKey !== 'string' || raw.objectKey === '')) {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 objectKey 非法`);
    }
    if (version === 2 && (typeof raw.objectKey !== 'string' || raw.objectKey === '')) {
      return invalid('snapshot-invalid', `v2 快照会话 ${raw.devSessionId} 缺少 objectKey`);
    }
    if (raw.role !== undefined && !ROLES.includes(raw.role)) {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 role 非法`);
    }
    if (raw.isDefault !== undefined && typeof raw.isDefault !== 'boolean') {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 isDefault 非法`);
    }
    if (raw.topicName !== undefined && raw.topicName !== null && typeof raw.topicName !== 'string') {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 topicName 非法`);
    }
    if (raw.display !== undefined && (raw.display === null || typeof raw.display !== 'object' || Array.isArray(raw.display))) {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 display 非法`);
    }
    if (raw.createdAt !== undefined && !Number.isFinite(raw.createdAt)) {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 createdAt 非法`);
    }
    if (raw.updatedAt !== undefined && !Number.isFinite(raw.updatedAt)) {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 updatedAt 非法`);
    }
    if (raw.gapCount !== undefined && (!Number.isInteger(raw.gapCount) || raw.gapCount < 0)) {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 gapCount 非法`);
    }
    if (raw.operations !== undefined) {
      if (!Array.isArray(raw.operations)) {
        return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 operations 必须是数组`);
      }
      for (const operation of raw.operations) {
        if (operation === null || typeof operation !== 'object' || Array.isArray(operation)
          || typeof operation.kind !== 'string' || operation.kind.trim() === '') {
          return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 operation 非法`);
        }
        if (operation.at !== undefined && !Number.isFinite(operation.at)) {
          return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 operation.at 非法`);
        }
        if (operation.role !== undefined && !ROLES.includes(operation.role)) {
          return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 operation.role 非法`);
        }
        if (operation.roundId !== undefined && operation.roundId !== null
          && (typeof operation.roundId !== 'string' || operation.roundId === '')) {
          return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 operation.roundId 非法`);
        }
        if (operation.evidenceRefs !== undefined && !Array.isArray(operation.evidenceRefs)) {
          return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 operation.evidenceRefs 非法`);
        }
      }
    }
    if (!Array.isArray(raw.rounds)) {
      return invalid('snapshot-invalid', `快照会话 ${raw.devSessionId} 的 rounds 必须是数组`);
    }
    for (const round of raw.rounds) {
      if (round === null || typeof round !== 'object' || Array.isArray(round)) {
        return invalid('snapshot-invalid', '快照轮次条目必须是对象');
      }
      if (typeof round.roundId !== 'string' || round.roundId === '') {
        return invalid('snapshot-invalid', '快照轮次缺少 roundId');
      }
      if (seenRounds.has(round.roundId)) {
        return invalid('snapshot-invalid', `快照轮次重复：${round.roundId}`);
      }
      seenRounds.add(round.roundId);
      if (round.devSessionId !== undefined && round.devSessionId !== raw.devSessionId) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 归属会话不一致`);
      }
      if (round.state !== undefined && !['active', 'closed', 'interrupted'].includes(round.state)) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 state 非法`);
      }
      if (round.openedAt !== undefined && !Number.isFinite(round.openedAt)) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 openedAt 非法`);
      }
      if (round.closedAt !== undefined && round.closedAt !== null && !Number.isFinite(round.closedAt)) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 closedAt 非法`);
      }
      if (round.roundNumber !== undefined && (!Number.isInteger(round.roundNumber) || round.roundNumber < 1)) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 roundNumber 非法`);
      }
      if (round.events !== undefined && !Array.isArray(round.events)) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 events 非法`);
      }
      if (round.operators !== undefined && !Array.isArray(round.operators)) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 operators 非法`);
      }
      if (round.gaps !== undefined && !Array.isArray(round.gaps)) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 gaps 非法`);
      }
      if (round.display !== undefined && (round.display === null || typeof round.display !== 'object' || Array.isArray(round.display))) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 display 非法`);
      }
      if (round.archive !== undefined && round.archive !== null
        && (typeof round.archive !== 'object' || Array.isArray(round.archive))) {
        return invalid('snapshot-invalid', `快照轮次 ${round.roundId} 的 archive 非法`);
      }
    }
  }
  if (document.operations !== undefined) {
    if (!Array.isArray(document.operations)) {
      return invalid('snapshot-invalid', '快照 operations 必须是数组');
    }
    const seenOperationKeys = new Set();
    for (const operation of document.operations) {
      if (operation === null || typeof operation !== 'object' || Array.isArray(operation)) {
        return invalid('snapshot-invalid', '快照操作键条目必须是对象');
      }
      if (typeof operation.key !== 'string' || operation.key === '') {
        return invalid('snapshot-invalid', '快照操作键缺少 key');
      }
      if (seenOperationKeys.has(operation.key)) {
        return invalid('snapshot-invalid', `快照操作键重复：${operation.key}`);
      }
      seenOperationKeys.add(operation.key);
      if (typeof operation.t !== 'string' || !['open', 'topic', 'attach', 'state', 'end', 'gap', 'operation'].includes(operation.t)) {
        return invalid('snapshot-invalid', `快照操作键 ${operation.key} 类型非法`);
      }
      if (!Number.isInteger(operation.seq) || operation.seq < 0) {
        return invalid('snapshot-invalid', `快照操作键 ${operation.key} 的 seq 非法`);
      }
      if (operation.devSessionId !== null && typeof operation.devSessionId !== 'string') {
        return invalid('snapshot-invalid', `快照操作键 ${operation.key} 的 devSessionId 非法`);
      }
      if (operation.roundId !== null && typeof operation.roundId !== 'string') {
        return invalid('snapshot-invalid', `快照操作键 ${operation.key} 的 roundId 非法`);
      }
    }
  }
  return null;
}

export class PersistentSessionStore {
  #filePath;
  #journalPath;
  #fs;
  #now;
  #compactThresholdBytes;
  #sessions = new Map();
  /** devSessionId → 单调成员序号（会话入库顺序，仅用于固定首屏分页快照成员，不改真实 createdAt） */
  #sessionMemberSeq = new Map();
  #nextSessionMemberSeq = 0;
  /** objectMapKey → Set<devSessionId> */
  #objects = new Map();
  #roundById = new Map();
  #activeBySession = new Map();
  #activeByRuntime = new Map();
  #roundsByArchiveDirectory = new Map();
  /** devSessionId → Array<{roundId, gap}>：缺口索引，摘要取最近 CARD_GAP_LIMIT 条 */
  #gapsBySession = new Map();
  #seq = 0;
  #journalBytes = 0;
  #journalNeedsSeparator = false;
  #snapshotBytes = 0;
  #operationIndexBytes = 0;
  #capacityBudget;
  #snapshotUncertain = false;
  #journalUncertain = false;
  /** 读/校验/历史缺件/写失败等不可确认时的降级状态；非 null 时禁止任何写入/压缩/清理。 */
  #degraded = null;
  /** 日志末尾存在可证未提交的坏尾；下次写入前必须先落盘验真新快照再退役旧日志。 */
  #journalTailUncommitted = false;
  /** 串行写锁（同步 I/O 临界区）；写入失败必须在释放锁前置故障态。 */
  #writeLockHeld = false;
  /** 稳定操作键 → 已提交记录元数据；用于回包不明记录的去重与重启后幂等。 */
  #operationIndex = new Map();

  constructor({
    filePath = null,
    now = Date.now,
    fileSystem = null,
    compactThresholdBytes = DEFAULT_COMPACT_THRESHOLD_BYTES,
    capacityBudget = null,
  } = {}) {
    this.#filePath = typeof filePath === 'string' && filePath.trim() !== '' ? filePath : null;
    this.#journalPath = this.#filePath === null ? null : `${this.#filePath}.journal`;
    this.#now = typeof now === 'function' ? now : Date.now;
    this.#fs = normalizeFileSystem(fileSystem);
    this.#compactThresholdBytes = Number.isInteger(compactThresholdBytes) && compactThresholdBytes >= 0
      ? compactThresholdBytes
      : DEFAULT_COMPACT_THRESHOLD_BYTES;
    this.#capacityBudget = normalizeCapacityBudget(capacityBudget);
    if (this.#filePath !== null) this.#load();
  }

  get filePath() {
    return this.#filePath;
  }

  encodePaginationCursor(payload) {
    return encodePersistentCursorWithKey(payload, PAGINATION_CURSOR_SERVER_KEY);
  }

  decodePaginationCursor(cursor, kind) {
    return decodePersistentCursorWithKey(cursor, kind, PAGINATION_CURSOR_SERVER_KEY);
  }

  /** 降级状态（供上层感知）：null 表示可读写；非 null 时原件已被保留且所有写入被拒绝。 */
  get degraded() {
    return this.#degraded;
  }

  get degradedState() {
    return this.#degraded;
  }

  get isDegraded() {
    return this.#degraded !== null;
  }

  getStatus() {
    return Object.freeze({
      status: this.#degraded === null ? 'ready' : 'degraded',
      degraded: this.#degraded !== null,
      writable: this.#degraded === null,
      reason: this.#degraded?.reason ?? null,
      message: this.#degraded?.message ?? null,
      sequence: this.#seq,
      journalTailUncommitted: this.#journalTailUncommitted,
      capacity: capacityStatusOf({
        budget: this.#capacityBudget,
        compactThresholdBytes: this.#compactThresholdBytes,
        snapshotBytes: this.#snapshotBytes,
        journalBytes: this.#journalBytes,
        operationIndexEntries: this.#operationIndex.size,
        operationIndexRecordBytes: this.#operationIndexBytes,
        degraded: this.#degraded !== null,
        snapshotUncertain: this.#snapshotUncertain,
        journalUncertain: this.#journalUncertain,
      }),
    });
  }

  get status() {
    return this.getStatus();
  }

  #setDegraded(reason, message, details = {}) {
    if (this.#degraded !== null) return;
    this.#degraded = Object.freeze({
      degraded: true,
      status: 'degraded',
      writable: false,
      code: 'session/persistent-degraded',
      reason,
      message,
      ...details,
    });
  }

  /** 故障后核实文件实际占用；无法核实返回 null，供容量状态区分“实占”与“不确定”。 */
  #actualFileBytes(path) {
    if (path === null || typeof this.#fs.statSync !== 'function') return null;
    try {
      const size = this.#fs.statSync(path)?.size;
      return Number.isInteger(size) && size >= 0 ? size : null;
    } catch {
      return null;
    }
  }

  /**
   * 启动诊断路径：按可核实实占预警，无法核实时明确标示不确定；正常新库（文件不存在）不误报。
   * existsSync 本身也可能持续抛错，因此存在性检查容错为 null（未知），再尝试 stat 核实大小；
   * 诊断路径自身绝不抛错打断原有只读降级。
   */
  #capLoadBytes(path, metric) {
    try {
      let exists = null;
      if (typeof this.#fs.existsSync === 'function') {
        try { exists = Boolean(this.#fs.existsSync(path)); } catch { exists = null; }
      }
      const actual = this.#actualFileBytes(path);
      let bytes = null;
      let uncertain = false;
      if (exists === false) {
        bytes = 0;
        uncertain = false;
      } else if (actual !== null) {
        bytes = actual;
        uncertain = false;
      } else {
        bytes = null;
        uncertain = true;
      }
      if (metric === 'snapshotBytes') {
        if (bytes !== null) this.#snapshotBytes = bytes;
        this.#snapshotUncertain = uncertain;
      } else {
        if (bytes !== null) this.#journalBytes = bytes;
        this.#journalUncertain = uncertain;
      }
    } catch {
      // 诊断路径自身容错：不打断原有只读降级与原始降级原因。
      if (metric === 'snapshotBytes') this.#snapshotUncertain = true;
      else this.#journalUncertain = true;
    }
  }

  /** 对未验证的一侧分别独立核实快照与日志，任一文件出错都不掩盖另一侧已知超限。 */
  #capLoadAccounting(snapshotVerified, journalVerified) {
    if (!snapshotVerified) this.#capLoadBytes(this.#filePath, 'snapshotBytes');
    if (!journalVerified) this.#capLoadBytes(this.#journalPath, 'journalBytes');
  }

  #assertWritable(operation) {
    if (this.#degraded === null) return;
    throw new PersistentSessionError(
      'session/persistent-degraded',
      `持久会话存储已降级（${this.#degraded.reason}），已保留原始文件并禁止写入/压缩/清理`,
      { degraded: true, reason: this.#degraded.reason, operation },
    );
  }

  #withWriteLock(operation, action) {
    this.#assertWritable(operation);
    if (this.#writeLockHeld) {
      throw new PersistentSessionError(
        'session/persistent-write-busy',
        '持久会话写入正忙，拒绝重入/并发写入',
        { busy: true, operation },
      );
    }
    this.#writeLockHeld = true;
    try {
      return action();
    } finally {
      this.#writeLockHeld = false;
    }
  }

  #operationApplied(operationKey) {
    if (typeof operationKey !== 'string' || operationKey === '') return null;
    return this.#operationIndex.get(operationKey) ?? null;
  }

  #storeOperationRecord(operationKey, record) {
    const previous = this.#operationIndex.get(operationKey);
    if (previous !== undefined) this.#operationIndexBytes -= operationIndexRecordBytes(previous);
    this.#operationIndex.set(operationKey, record);
    this.#operationIndexBytes += operationIndexRecordBytes(record);
  }

  #rememberOperation(operationKey, entry) {
    if (!isTrustedOperationKey(operationKey)) return;
    this.#storeOperationRecord(operationKey, operationIndexRecordOf(operationKey, entry));
  }

  /* ─────────────────────────── 读口 ─────────────────────────── */

  /**
   * 单会话读取。默认只回最近 CARD_ROUND_LIMIT 轮（有界），完整历史走
   * `getRoundsPage` / `getRoundContext`；不随全部历史 clone。
   */
  get(devSessionId, { scope = null, roundLimit = CARD_ROUND_LIMIT } = {}) {
    if (typeof devSessionId !== 'string' || devSessionId === '') return null;
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    return this.#cloneSessionBounded(session, roundLimit);
  }

  list({ scope = null, roundLimit = CARD_ROUND_LIMIT } = {}) {
    return [...this.#sessions.values()]
      .filter((session) => this.#visible(session, scope))
      .sort((left, right) => (left.createdAt - right.createdAt)
        || left.devSessionId.localeCompare(right.devSessionId))
      .map((session) => this.#cloneSessionBounded(session, roundLimit));
  }

  /** 卡片/列表专用轻量摘要：无全历史 clone，runIds/gaps/active 有界。 */
  getSummary(devSessionId, { scope = null } = {}) {
    if (typeof devSessionId !== 'string' || devSessionId === '') return null;
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    return this.#summary(session);
  }

  listSummaries({ scope = null } = {}) {
    return [...this.#sessions.values()]
      .filter((session) => this.#visible(session, scope))
      .sort((left, right) => (left.createdAt - right.createdAt)
        || left.devSessionId.localeCompare(right.devSessionId))
      .map((session) => this.#summary(session));
  }

  /**
   * 持久会话/主题卡分页（稳定快照游标）：按 `(createdAt, devSessionId)` 升序；
   * 游标同时记录上一页最后一项与首页快照单调成员序号上界，翻页期间新建的会话
   * （即使同毫秒或时钟回拨）均拥有更大成员序号、不进入旧游标后续页与 total，
   * 旧项不重不漏且不改真实创建时间；重新从头页查询才会看到新增会话。
   */
  listSummariesPage({ scope = null, cursor = null, limit = 50 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new TypeError('limit must be an integer between 1 and 200');
    }
    const projectKey = scope !== null && typeof scope === 'object' && scope.level === 'project'
      ? scope.projectKey
      : null;
    let after = null;
    let snapshotMaxSeq = null;
    let snapshotUpperId = null;
    if (cursor !== null && cursor !== undefined) {
      const decoded = this.decodePaginationCursor(cursor, 'sessions');
      if (decoded.p !== projectKey || !Number.isFinite(decoded.a)
        || typeof decoded.d !== 'string' || decoded.d === ''
        || !Number.isInteger(decoded.m) || decoded.m < 1 || decoded.m > this.#nextSessionMemberSeq
        || typeof decoded.md !== 'string' || decoded.md === '') {
        throw new PersistentSessionError('session/validation-failed', '分页游标无效');
      }
      after = { createdAt: decoded.a, devSessionId: decoded.d };
      snapshotMaxSeq = decoded.m;
      snapshotUpperId = decoded.md;
    }
    const compareKeys = (left, right) => (left.createdAt - right.createdAt)
      || left.devSessionId.localeCompare(right.devSessionId);
    const all = [...this.#sessions.values()]
      .filter((session) => this.#visible(session, scope))
      .sort(compareKeys);
    if (after !== null && snapshotMaxSeq !== null && snapshotUpperId !== null) {
      const afterSession = all.find((session) => session.createdAt === after.createdAt
        && session.devSessionId === after.devSessionId);
      const afterSeq = afterSession === undefined
        ? null
        : (this.#sessionMemberSeq.get(afterSession.devSessionId) ?? null);
      const snapshotUpperExists = all.some((session) => session.devSessionId === snapshotUpperId
        && this.#sessionMemberSeq.get(session.devSessionId) === snapshotMaxSeq);
      if (afterSession === undefined || afterSeq === null || afterSeq > snapshotMaxSeq || !snapshotUpperExists) {
        throw new PersistentSessionError('session/validation-failed', '分页游标无效');
      }
    }
    if (snapshotMaxSeq === null && all.length > 0) {
      let maxSeq = 0;
      let upperId = null;
      for (const session of all) {
        const seq = this.#sessionMemberSeq.get(session.devSessionId) ?? 0;
        if (seq > maxSeq) {
          maxSeq = seq;
          upperId = session.devSessionId;
        }
      }
      if (maxSeq > 0 && upperId !== null) {
        snapshotMaxSeq = maxSeq;
        snapshotUpperId = upperId;
      }
    }
    const snapshotSessions = snapshotMaxSeq === null
      ? all
      : all.filter((session) => (this.#sessionMemberSeq.get(session.devSessionId) ?? Infinity) <= snapshotMaxSeq);
    const eligible = snapshotSessions.filter((session) => after === null || compareKeys(session, after) > 0);
    const pageSessions = eligible.slice(0, limit);
    const last = pageSessions.at(-1);
    const hasMore = eligible.length > limit;
    const nextCursor = hasMore && last !== undefined && snapshotMaxSeq !== null && snapshotUpperId !== null
      ? this.encodePaginationCursor({
        v: PAGINATION_CURSOR_VERSION,
        k: 'sessions',
        p: projectKey,
        a: last.createdAt,
        d: last.devSessionId,
        m: snapshotMaxSeq,
        md: snapshotUpperId,
      })
      : null;
    return {
      total: snapshotSessions.length,
      limit,
      items: pageSessions.map((session) => this.#summary(session)),
      nextCursor,
      hasMore,
    };
  }

  getRound(devSessionId, roundId, { scope = null } = {}) {
    if (typeof devSessionId !== 'string' || typeof roundId !== 'string') return null;
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    const location = this.#roundById.get(roundId);
    if (location === undefined || location.devSessionId !== session.devSessionId) return null;
    return clone(location.round);
  }

  getRoundContext(devSessionId, roundId, { scope = null } = {}) {
    if (typeof devSessionId !== 'string' || typeof roundId !== 'string') return null;
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    const location = this.#roundById.get(roundId);
    if (location === undefined || location.devSessionId !== session.devSessionId) return null;
    return { session: this.#metaOf(session), round: clone(location.round) };
  }

  /** 按轮次号索引倒序分页（最新在前）——不 clone 全历史，也不线性扫完整 rounds。 */
  getRoundsPage(devSessionId, { scope = null, offset = 0, limit = 20, cursor = null } = {}) {
    if (typeof devSessionId !== 'string' || devSessionId === '') return null;
    if (!Number.isInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative integer');
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError('limit must be an integer between 1 and 200');
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    const total = session.rounds.length;
    const operationCounts = operationCountByRoundOf(session);
    let start;
    if (cursor !== null && cursor !== undefined) {
      if (offset !== 0) {
        throw new PersistentSessionError('session/validation-failed', '分页游标不能与 offset 同时使用');
      }
      const decoded = this.decodePaginationCursor(cursor, 'rounds');
      if (decoded.d !== devSessionId || decoded.p !== session.projectKey
        || !Number.isInteger(decoded.i) || decoded.i < 0 || decoded.i >= total
        || typeof decoded.r !== 'string' || decoded.r === '') {
        throw new PersistentSessionError('session/validation-failed', '分页游标无效');
      }
      if (session.rounds[decoded.i]?.roundId !== decoded.r) {
        throw new PersistentSessionError('session/validation-failed', '分页游标无效');
      }
      start = decoded.i;
    } else {
      start = total === 0 ? -1 : Math.max(0, total - 1 - offset);
    }
    const rounds = [];
    let index = start;
    for (; index >= 0 && rounds.length < limit; index -= 1) {
      const round = session.rounds[index];
      rounds.push(persistentRoundSummary(round, operationCounts.get(round.roundId) ?? 0));
    }
    const hasMore = index >= 0;
    const nextCursor = hasMore
      ? this.encodePaginationCursor({
        v: PAGINATION_CURSOR_VERSION,
        k: 'rounds',
        p: session.projectKey,
        d: session.devSessionId,
        i: index,
        r: session.rounds[index]?.roundId ?? null,
      })
      : null;
    const effectiveOffset = cursor !== null && cursor !== undefined
      ? (start >= 0 ? total - 1 - start : total)
      : offset;
    return {
      devSessionId: session.devSessionId,
      projectKey: session.projectKey,
      topicId: session.topicId,
      topicName: session.topicName ?? null,
      isDefault: session.isDefault === true,
      total,
      offset: effectiveOffset,
      limit,
      rounds,
      nextCursor,
      hasMore,
    };
  }

  /**
   * 解析一次新连接要归属的持久会话：
   *  - 显式 topicSessionId：必须存在、同项目、同角色且同一可信对象（objectKey）；
   *  - 否则续该对象的默认会话；尚无默认会话时返回 willCreateDefault（由 openRound 原子创建）。
   */
  resolveOpenSession({ projectKey, objectKey = null, topicSessionId = null, role = null } = {}) {
    if (typeof topicSessionId === 'string' && topicSessionId !== '') {
      const session = this.#sessions.get(topicSessionId);
      if (session === undefined) {
        throw new PersistentSessionError('session/topic-not-found', `没有持久主题会话 ${topicSessionId}`);
      }
      if (session.projectKey !== projectKey) {
        throw new PersistentSessionError('session/topic-not-found', `持久主题会话 ${topicSessionId} 属于其他项目`);
      }
      if (role !== null && session.role !== role && !['debug', 'flash'].includes(role)) {
        throw new PersistentSessionError('session/topic-not-found', `持久主题会话 ${topicSessionId} 不是 ${role} 会话`);
      }
      if (typeof objectKey === 'string' && objectKey !== '' && session.objectKey !== objectKey) {
        throw new PersistentSessionError(
          'session/topic-not-found',
          `持久主题会话 ${topicSessionId} 不属于可信对象 ${objectKey}`,
          { reason: 'topic-object-mismatch' },
        );
      }
      return {
        session: this.#metaOf(session),
        devSessionId: session.devSessionId,
        isDefault: session.isDefault,
        willCreateDefault: false,
        topicSessionId: session.devSessionId,
      };
    }
    if (typeof objectKey === 'string' && objectKey !== '') {
      const existing = this.#findDefault(projectKey, objectKey);
      if (existing !== undefined) {
        return {
          session: this.#metaOf(existing),
          devSessionId: existing.devSessionId,
          isDefault: true,
          willCreateDefault: false,
          topicSessionId: null,
        };
      }
    }
    return {
      session: null,
      devSessionId: null,
      isDefault: true,
      willCreateDefault: true,
      topicSessionId: null,
    };
  }

  /* ─────────────────────────── 写口：轮次 ─────────────────────────── */

  openRound({
    projectKey,
    objectKey = null,
    topicSessionId = null,
    identityKind = 'serial-stable',
    identityTrusted = true,
    role = 'serial',
    targetDeviceId = null,
    executionHostId = null,
    runtimeSessionId,
    channelId = null,
    archive = null,
    display = {},
    operator = null,
    dshSessionId = null,
    generation = 0,
    at = undefined,
    operationKey: operationKeyOption = null,
    operationId = null,
  } = {}) {
    this.#assertWritable('openRound');
    if (typeof projectKey !== 'string' || projectKey.trim() === '') {
      throw new PersistentSessionError('session/validation-failed', 'persistent session requires projectKey');
    }
    if (typeof runtimeSessionId !== 'string' || runtimeSessionId === '') {
      throw new PersistentSessionError('session/validation-failed', 'persistent round requires runtimeSessionId');
    }
    const openedAt = Number.isFinite(at) ? at : this.#now();
    const explicitOperationId = normalizeOperationId(operationKeyOption) ?? normalizeOperationId(operationId);
    const operationKey = explicitOperationId !== null
      ? scopedOperationKey('open', {
        projectKey,
        devSessionId: '',
        roundId: '',
        caller: operator,
        operationId: explicitOperationId,
        bindings: [runtimeSessionId, objectKey ?? '', topicSessionId ?? ''],
      })
      : openOperationKey({ projectKey, objectKey, topicSessionId, runtimeSessionId, caller: operator });
    const priorOperation = this.#operationApplied(operationKey);
    if (priorOperation !== null && priorOperation.roundId !== null) {
      const location = this.#roundById.get(priorOperation.roundId);
      const priorSession = location === undefined ? undefined : this.#sessions.get(location.devSessionId);
      if (location !== undefined && priorSession !== undefined) {
        return {
          created: false,
          deduplicated: true,
          devSessionId: priorSession.devSessionId,
          roundId: location.round.roundId,
          session: this.#metaOf(priorSession),
          round: clone(location.round),
        };
      }
    }
    const cleanDisplay = display !== null && typeof display === 'object' ? { ...display } : {};
    const cleanDsh = typeof dshSessionId === 'string' && dshSessionId.trim() !== '' ? dshSessionId.trim() : null;
    let session = null;
    let createdSession = false;
    if (typeof topicSessionId === 'string' && topicSessionId !== '') {
      if (typeof objectKey !== 'string' || objectKey === '') {
        throw new PersistentSessionError('session/validation-failed', 'persistent topic open requires objectKey');
      }
      const resolved = this.resolveOpenSession({ projectKey, objectKey, topicSessionId, role });
      session = this.#sessions.get(resolved.devSessionId);
    } else {
      if (typeof objectKey !== 'string' || objectKey === '') {
        throw new PersistentSessionError('session/validation-failed', 'persistent session requires objectKey');
      }
      const existingDefault = this.#findDefault(projectKey, objectKey);
      if (existingDefault !== undefined) {
        session = existingDefault;
      } else {
        createdSession = true;
      }
    }
    const roundNumber = session === null ? 1 : session.rounds.length + 1;
    const devSessionId = session === null
      ? derivePersistentSessionId(projectKey, objectKey, 'default')
      : session.devSessionId;
    const roundId = newRoundId();
    const round = {
      roundId,
      runId: roundId,
      roundNumber,
      devSessionId,
      projectKey,
      topicId: session === null ? 'default' : session.topicId,
      channelId: typeof channelId === 'string' && channelId !== ''
        ? channelId
        : `${runtimeSessionId}:${role}`,
      runtimeSessionId,
      role,
      state: 'active',
      openedAt,
      closedAt: null,
      closeReason: null,
      generation: Number.isInteger(generation) ? generation : 0,
      reconnects: 0,
      disconnectedAt: null,
      everConnected: true,
      operators: [],
      events: [],
      gaps: [],
      nextSeq: 1,
      archive: normalizeArchive(archive),
      display: cleanDisplay,
    };
    addOperator(round, operator, 'open', openedAt);
    appendEvent(round, {
      kind: 'opened',
      at: openedAt,
      generation: round.generation,
      operator: cleanOperatorInput(operator),
      detail: null,
    });
    let entry;
    if (createdSession) {
      const meta = {
        devSessionId,
        projectKey,
        objectKey,
        topicId: 'default',
        topicName: null,
        isDefault: true,
        identityKind,
        identityTrusted: identityTrusted !== false,
        role: ROLES.includes(role) ? role : 'serial',
        targetDeviceId: targetDeviceId ?? null,
        executionHostId: executionHostId ?? null,
        name: typeof cleanDisplay.name === 'string' && cleanDisplay.name.trim() !== ''
          ? cleanDisplay.name.trim()
          : '默认会话',
        display: cleanDisplay,
        createdAt: openedAt,
        updatedAt: openedAt,
        lastDshSessionId: cleanDsh,
        gapCount: 0,
      };
      entry = this.#commitJournal({ t: 'open', operationKey, devSessionId, session: meta, metaPatch: null, round });
    } else {
      const metaPatch = {
        display: { ...(session.display ?? {}), ...cleanDisplay },
        name: session.isDefault && typeof cleanDisplay.name === 'string' && cleanDisplay.name.trim() !== ''
          ? cleanDisplay.name.trim()
          : session.name,
        updatedAt: openedAt,
        ...cleanDsh === null ? {} : { lastDshSessionId: cleanDsh },
      };
      entry = this.#commitJournal({ t: 'open', operationKey, devSessionId, session: null, metaPatch, round });
    }
    const applied = this.#sessions.get(entry.devSessionId);
    const appliedRound = this.#roundById.get(roundId)?.round ?? round;
    return {
      created: true,
      devSessionId: applied.devSessionId,
      roundId,
      session: this.#metaOf(applied),
      round: clone(appliedRound),
    };
  }

  /** 手动新建并命名独立主题会话（同一对象下；已有同 topicId 时幂等返回）。 */
  createTopicSession({
    projectKey,
    objectKey = null,
    identityKind = 'serial-stable',
    identityTrusted = true,
    role = 'serial',
    targetDeviceId = null,
    executionHostId = null,
    display = {},
    name,
    topicId = null,
    at = undefined,
    operationKey: operationKeyOption = null,
    operationId = null,
  } = {}) {
    this.#assertWritable('createTopicSession');
    if (typeof projectKey !== 'string' || projectKey.trim() === '') {
      throw new PersistentSessionError('session/validation-failed', 'persistent topic requires projectKey');
    }
    const topicName = typeof name === 'string' ? name.trim() : '';
    if (topicName === '') {
      throw new PersistentSessionError('session/validation-failed', '主题会话需要非空名称');
    }
    const created = Number.isFinite(at) ? at : this.#now();
    const resolvedObjectKey = typeof objectKey === 'string' && objectKey !== ''
      ? objectKey
      : `manual:${randomBytes(8).toString('hex')}`;
    const ids = this.#objects.get(this.#objectMapKey(projectKey, resolvedObjectKey));
    if (typeof topicId === 'string' && topicId.trim() !== '' && ids !== undefined) {
      for (const id of ids) {
        const candidate = this.#sessions.get(id);
        if (candidate !== undefined && candidate.topicId === topicId.trim()) {
          return { created: false, session: this.#metaOf(candidate) };
        }
      }
    }
    const resolvedTopicId = typeof topicId === 'string' && topicId.trim() !== ''
      ? topicId.trim()
      : `topic_${randomBytes(6).toString('hex')}`;
    const devSessionId = derivePersistentSessionId(projectKey, resolvedObjectKey, resolvedTopicId);
    const explicitOperationId = normalizeOperationId(operationKeyOption) ?? normalizeOperationId(operationId);
    const operationKey = topicOperationKey({ projectKey, devSessionId, operationId: explicitOperationId });
    const priorOperation = this.#operationApplied(operationKey);
    if (priorOperation !== null) {
      const priorSession = this.#sessions.get(priorOperation.devSessionId);
      if (priorSession !== undefined) return { created: false, session: this.#metaOf(priorSession) };
    }
    const meta = {
      devSessionId,
      projectKey,
      objectKey: resolvedObjectKey,
      topicId: resolvedTopicId,
      topicName,
      isDefault: false,
      identityKind,
      identityTrusted: identityTrusted !== false,
      role: ROLES.includes(role) ? role : 'serial',
      targetDeviceId: targetDeviceId ?? null,
      executionHostId: executionHostId ?? null,
      name: topicName,
      display: display !== null && typeof display === 'object' ? { ...display } : {},
      createdAt: created,
      updatedAt: created,
      lastDshSessionId: null,
      gapCount: 0,
    };
    this.#commitJournal({ t: 'topic', operationKey, devSessionId, session: meta });
    return { created: true, session: this.#metaOf(this.#sessions.get(devSessionId)) };
  }

  attachRound({
    devSessionId = null,
    runtimeSessionId = null,
    projectKey = null,
    actor,
    agent,
    kind,
    clientId,
    eventKind = 'attached',
    actionName = null,
    at = undefined,
    operationKey: operationKeyOption = null,
    operationId = null,
  } = {}) {
    this.#assertWritable('attachRound');
    const attachedAt = Number.isFinite(at) ? at : this.#now();
    const found = this.#findActiveRound({ devSessionId, runtimeSessionId, projectKey });
    if (found === null) return null;
    const { session, round } = found;
    const operator = { actor, agent, kind, clientId };
    const action = actionName ?? eventKind;
    const explicitOperationId = normalizeOperationId(operationKeyOption) ?? normalizeOperationId(operationId);
    const operationKey = explicitOperationId === null
      ? null
      : scopedOperationKey('attach', {
        projectKey: session.projectKey,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        caller: operator,
        operationId: explicitOperationId,
        bindings: [action],
      });
    if (operationKey !== null && this.#operationApplied(operationKey) !== null) {
      return {
        created: false,
        deduplicated: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        session: this.#metaOf(session),
        round: clone(this.#roundById.get(round.roundId)?.round ?? round),
      };
    }
    this.#commitJournal({
      t: 'attach',
      operationKey,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
      at: attachedAt,
      updatedAt: attachedAt,
      operator,
      actionName: action,
      event: { kind: eventKind, at: attachedAt, generation: round.generation, detail: null },
    });
    return {
      created: false,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
      session: this.#metaOf(session),
      round: clone(this.#roundById.get(round.roundId)?.round ?? round),
    };
  }

  /**
   * 运行期会话状态帧 → 当前活跃轮次。
   *  - 旧代次（frame.generation < round.generation）直接丢弃并返回 stale；
   *  - 掉线帧记录 disconnected 并推进权威代次；connected 帧推进代次并累计一次 reconnects；
   *  - 重复 connected 不重复累计；已封轮/不匹配的 runtime 一律拒绝（旧 close 不污染新轮）。
   */
  onRuntimeState({
    runtimeSessionId,
    roundId = null,
    state,
    generation,
    at = undefined,
    detail = null,
    operationKey = null,
    operationId = null,
  } = {}) {
    this.#assertWritable('onRuntimeState');
    const found = this.#findActiveRound({ runtimeSessionId });
    if (found === null) {
      return { accepted: false, reason: 'not-active', stale: true };
    }
    const { session, round } = found;
    if (typeof roundId === 'string' && roundId !== '' && round.roundId !== roundId) {
      const exists = this.#roundById.has(roundId);
      return {
        accepted: false,
        reason: exists ? 'round-mismatch' : 'not-active',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    if (!Number.isInteger(generation) || generation < round.generation) {
      return {
        accepted: false,
        reason: 'stale-generation',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    const atValue = Number.isFinite(at) ? at : this.#now();
    const eventGeneration = generation;
    const explicitOperationId = normalizeOperationId(operationKey) ?? normalizeOperationId(operationId);
    const requestOperationKey = explicitOperationId === null
      ? null
      : scopedOperationKey('state', {
        projectKey: session.projectKey,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        caller: null,
        operationId: explicitOperationId,
        bindings: [state, generation, detail ?? ''],
      });
    if (requestOperationKey !== null && this.#operationApplied(requestOperationKey) !== null) {
      return {
        accepted: true,
        duplicate: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        generation: round.generation,
      };
    }
    if (state === 'connected') {
      if (generation > round.generation) {
        this.#commitJournal({
          t: 'state',
          ...requestOperationKey !== null ? { operationKey: requestOperationKey } : {},
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          generation,
          reconnects: round.reconnects + 1,
          disconnectedAt: null,
          connected: true,
          updatedAt: atValue,
          event: { kind: 'reconnected', at: atValue, generation: eventGeneration, detail },
        });
        return {
          accepted: true,
          reconnected: true,
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          generation,
        };
      }
      if (round.disconnectedAt !== null) {
        this.#commitJournal({
          t: 'state',
          ...requestOperationKey !== null ? { operationKey: requestOperationKey } : {},
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          generation: round.generation,
          reconnects: round.reconnects + 1,
          disconnectedAt: null,
          connected: true,
          updatedAt: atValue,
          event: { kind: 'reconnected', at: atValue, generation: eventGeneration, detail },
        });
        return {
          accepted: true,
          reconnected: true,
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          generation: round.generation,
        };
      }
      return {
        accepted: true,
        duplicate: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    if (state === 'reconnecting' || state === 'waiting-device' || state === 'error') {
      const nextGeneration = generation > round.generation ? generation : round.generation;
      const nextDisconnectedAt = round.disconnectedAt === null ? atValue : round.disconnectedAt;
      // 已处于同一代次的断线态：重复断线帧保持幂等（不重复写事件）。
      if (round.disconnectedAt !== null && nextGeneration === round.generation) {
        return {
          accepted: true,
          disconnected: false,
          duplicate: true,
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          generation: nextGeneration,
        };
      }
      let disconnected = false;
      let event = null;
      if (round.disconnectedAt === null) {
        disconnected = true;
        event = { kind: 'disconnected', at: atValue, generation: nextGeneration, detail };
      }
      this.#commitJournal({
        t: 'state',
        ...requestOperationKey !== null ? { operationKey: requestOperationKey } : {},
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        generation: nextGeneration,
        reconnects: round.reconnects,
        disconnectedAt: nextDisconnectedAt,
        connected: false,
        updatedAt: atValue,
        event,
      });
      return {
        accepted: true,
        disconnected,
        duplicate: !disconnected,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        generation: nextGeneration,
      };
    }
    return {
      accepted: true,
      duplicate: true,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
    };
  }

  /**
   * 封轮（close）。必须命中当前活跃轮次且 runtime/roundId/代次都对得上；
   * 旧 close / 旧代次 / 错配 roundId 一律拒绝，绝不触碰新轮。
   */
  endRound({
    runtimeSessionId = null,
    roundId = null,
    devSessionId = null,
    expectedGeneration = undefined,
    actor,
    agent,
    kind,
    clientId,
    reason = 'closed',
    at = undefined,
    operationKey: operationKeyOption = null,
    operationId = null,
  } = {}) {
    this.#assertWritable('endRound');
    const closedAt = Number.isFinite(at) ? at : this.#now();
    let session = null;
    let round = null;
    if (typeof devSessionId === 'string' && devSessionId !== '') {
      session = this.#sessions.get(devSessionId) ?? null;
      if (session === null) return { ok: false, reason: 'not-found', stale: true };
      if (typeof roundId === 'string' && roundId !== '') {
        const location = this.#roundById.get(roundId);
        round = location !== undefined && location.devSessionId === session.devSessionId ? location.round : null;
      } else if (typeof runtimeSessionId === 'string' && runtimeSessionId !== '') {
        const location = this.#findActiveRound({ devSessionId: session.devSessionId, runtimeSessionId });
        round = location === null ? null : location.round;
      }
    } else if (typeof roundId === 'string' && roundId !== '') {
      const location = this.#roundById.get(roundId);
      if (location !== undefined) {
        session = this.#sessions.get(location.devSessionId) ?? null;
        round = location.round;
      }
    } else if (typeof runtimeSessionId === 'string' && runtimeSessionId !== '') {
      const found = this.#findActiveRound({ runtimeSessionId });
      if (found !== null) {
        session = found.session;
        round = found.round;
      }
    }
    if (session === null || round === null) return { ok: false, reason: 'not-found', stale: true };
    if (typeof runtimeSessionId === 'string' && runtimeSessionId !== ''
      && round.runtimeSessionId !== runtimeSessionId) {
      return {
        ok: false,
        reason: 'runtime-mismatch',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    if (Number.isInteger(expectedGeneration) && round.generation > expectedGeneration) {
      return {
        ok: false,
        reason: 'stale-generation',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    const caller = { actor, agent, kind, clientId };
    const explicitOperationId = normalizeOperationId(operationKeyOption) ?? normalizeOperationId(operationId);
    const operationKey = explicitOperationId !== null
      ? scopedOperationKey('end', {
        projectKey: session.projectKey,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        caller,
        operationId: explicitOperationId,
        bindings: [reason, round.generation],
      })
      : endOperationKey({
        projectKey: session.projectKey,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        reason,
        generation: round.generation,
        caller,
      });
    if (operationKey !== null && this.#operationApplied(operationKey) !== null) {
      return {
        ok: true,
        deduplicated: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        round: clone(round),
      };
    }
    if (round.state !== 'active') {
      return {
        ok: false,
        reason: 'not-active',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    const operatorInput = (actor === undefined && agent === undefined && kind === undefined && clientId === undefined)
      ? null
      : { actor, agent, kind, clientId };
    this.#commitJournal({
      t: 'end',
      operationKey,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
      closedAt,
      closeReason: reason,
      generation: round.generation,
      operatorInput,
      updatedAt: closedAt,
      event: {
        kind: 'closed',
        at: closedAt,
        generation: round.generation,
        detail: reason === 'closed' ? null : reason,
      },
    });
    const finalRound = this.#roundById.get(round.roundId)?.round ?? round;
    return {
      ok: true,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
      round: clone(finalRound),
    };
  }

  /**
   * 独立操作记录（Debug/烧录等非连接轮次动作）：挂在持久会话上单列保存，
   * 同时在同一轮次时间线追加一条事件；不新增连接轮次、不受日志裁剪影响。
   * 显式 operationId（如 flashId）或 operationKey 用于稳定去重，绝不按内容猜重。
   */
  recordOperation({
    devSessionId = null,
    roundId = null,
    runtimeSessionId = null,
    kind,
    role = 'flash',
    operationId = null,
    state = 'succeeded',
    at = undefined,
    operator = null,
    detail = null,
    evidenceRefs = [],
    channelId = null,
    operationKey: operationKeyOption = null,
  } = {}) {
    this.#assertWritable('recordOperation');
    const cleanKind = typeof kind === 'string' ? kind.trim() : '';
    if (cleanKind === '') {
      throw new PersistentSessionError('session/validation-failed', 'persistent operation requires kind');
    }
    let session = null;
    let resolvedRound = null;
    if (typeof devSessionId === 'string' && devSessionId !== '') {
      session = this.#sessions.get(devSessionId) ?? null;
    }
    if (session === null && typeof runtimeSessionId === 'string' && runtimeSessionId !== '') {
      const found = this.#findActiveRound({ runtimeSessionId });
      if (found !== null) {
        session = found.session;
        resolvedRound = found.round;
      }
    }
    if (session === null) return { ok: false, reason: 'not-found' };
    let targetRoundId = typeof roundId === 'string' && roundId !== '' ? roundId : null;
    if (targetRoundId !== null) {
      const location = this.#roundById.get(targetRoundId);
      if (location === undefined || location.devSessionId !== session.devSessionId) {
        return { ok: false, reason: 'round-mismatch', devSessionId: session.devSessionId };
      }
      resolvedRound = location.round;
    } else if (resolvedRound === null && typeof runtimeSessionId === 'string' && runtimeSessionId !== '') {
      const found = this.#findActiveRound({ devSessionId: session.devSessionId, runtimeSessionId });
      if (found !== null) {
        resolvedRound = found.round;
        targetRoundId = found.round.roundId;
      }
    } else if (resolvedRound !== null) {
      targetRoundId = resolvedRound.roundId;
    }
    const recordedAt = Number.isFinite(at) ? at : this.#now();
    const cleanOperator = cleanOperatorInput(operator);
    const operation = normalizeOperationRecord({
      operationId: typeof operationId === 'string' && operationId.trim() !== '' ? operationId.trim() : null,
      kind: cleanKind,
      role,
      roundId: targetRoundId,
      runtimeSessionId: typeof runtimeSessionId === 'string' && runtimeSessionId !== ''
        ? runtimeSessionId
        : (resolvedRound?.runtimeSessionId ?? null),
      channelId: typeof channelId === 'string' && channelId !== ''
        ? channelId
        : (resolvedRound?.channelId ?? null),
      state: typeof state === 'string' && state.trim() !== '' ? state.trim() : 'unknown',
      at: recordedAt,
      actor: cleanOperator?.actor ?? 'agent',
      actorKind: cleanOperator?.kind ?? null,
      agent: cleanOperator?.agent ?? null,
      clientId: cleanOperator?.clientId ?? null,
      detail,
      evidenceRefs,
    });
    const explicitOperationId = normalizeOperationId(operationKeyOption) ?? normalizeOperationId(operationId);
    const operationKey = explicitOperationId === null
      ? null
      : scopedOperationKey('operation', {
        projectKey: session.projectKey,
        devSessionId: session.devSessionId,
        roundId: targetRoundId ?? '',
        caller: cleanOperator,
        operationId: explicitOperationId,
        // 使用归一后的有效 runtimeSessionId（省略时由轮次推导），保证显式/推导写法命中同一键。
        bindings: [cleanKind, operation.runtimeSessionId ?? ''],
      });
    const prior = this.#operationApplied(operationKey);
    if (prior !== null) {
      // 取回必须与去重键使用同一完整身份：kind + operationId + 轮次 + runtime + caller，
      // 不得只按 kind/id 取末条而跨 caller/轮返回错误记录。
      const exact = session.operations.filter((item) => item.kind === cleanKind
        && item.operationId === operation.operationId
        && item.roundId === (targetRoundId ?? null)
        && item.runtimeSessionId === (operation.runtimeSessionId ?? null)
        && item.actor === operation.actor
        && item.actorKind === operation.actorKind
        && item.agent === operation.agent
        && item.clientId === operation.clientId);
      return {
        ok: true,
        deduplicated: true,
        devSessionId: session.devSessionId,
        roundId: targetRoundId,
        operation: exact.length > 0 ? clone(exact[exact.length - 1]) : clone(operation),
      };
    }
    this.#commitJournal({
      t: 'operation',
      ...operationKey !== null ? { operationKey } : {},
      devSessionId: session.devSessionId,
      roundId: targetRoundId,
      updatedAt: recordedAt,
      operation,
    });
    const appliedSession = this.#sessions.get(session.devSessionId) ?? session;
    const appliedOps = appliedSession.operations;
    return {
      ok: true,
      devSessionId: appliedSession.devSessionId,
      roundId: targetRoundId,
      operation: appliedOps.length > 0 ? clone(appliedOps[appliedOps.length - 1]) : clone(operation),
    };
  }

  /** 独立操作分页（最新在前）；可按 roundId 过滤。 */
  listOperations(devSessionId, {
    scope = null, roundId = null, offset = 0, limit = 20,
  } = {}) {
    if (typeof devSessionId !== 'string' || devSessionId === '') return null;
    if (!Number.isInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative integer');
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError('limit must be an integer between 1 and 200');
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    const all = (session.operations ?? []).filter((operation) => (
      typeof roundId !== 'string' || roundId === '' || operation.roundId === roundId
    ));
    const newestFirst = [...all].reverse();
    return {
      devSessionId: session.devSessionId,
      projectKey: session.projectKey,
      roundId: typeof roundId === 'string' && roundId !== '' ? roundId : null,
      total: all.length,
      offset,
      limit,
      operations: newestFirst.slice(offset, offset + limit).map((operation) => clone(operation)),
    };
  }

  /** 单轮独立操作（按发生顺序）供时间线懒加载读取。 */
  getOperationsForRound(devSessionId, roundId, { scope = null, limit = CARD_OPERATION_LIMIT } = {}) {
    if (typeof devSessionId !== 'string' || typeof roundId !== 'string') return null;
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    const location = this.#roundById.get(roundId);
    if (location === undefined || location.devSessionId !== session.devSessionId) return null;
    const all = (session.operations ?? []).filter((operation) => operation.roundId === roundId);
    const cap = Number.isInteger(limit) && limit > 0 ? limit : CARD_OPERATION_LIMIT;
    return {
      total: all.length,
      truncated: all.length > cap,
      operations: all.slice(-cap).map((operation) => clone(operation)),
    };
  }

  /* ─────────────────────────── 缺口（日志裁剪不删摘要） ─────────────────────────── */

  /** 原始归档目录被裁剪后，只在对应轮次追加 gap 标记与事件，不删除任何摘要。 */
  markArchivePruned({ projectKey = null, removed = [], dryRun = false, at = undefined } = {}) {
    if (dryRun === true || !Array.isArray(removed) || removed.length === 0) return 0;
    this.#assertWritable('markArchivePruned');
    const markedAt = Number.isFinite(at) ? at : this.#now();
    let marked = 0;
    for (const entry of removed) {
      if (entry === null || typeof entry !== 'object' || typeof entry.directoryName !== 'string') continue;
      const roundIds = this.#roundsByArchiveDirectory.get(entry.directoryName);
      if (roundIds === undefined) continue;
      for (const roundId of [...roundIds]) {
        const location = this.#roundById.get(roundId);
        if (location === undefined) continue;
        const session = this.#sessions.get(location.devSessionId);
        if (session === undefined) continue;
        if (projectKey !== null && session.projectKey !== projectKey) continue;
        const round = location.round;
        if (round.gaps.some((gap) => gap.reason === 'archive-pruned'
          && gap.directoryName === entry.directoryName)) continue;
        const pruneReason = typeof entry.reason === 'string' ? entry.reason : null;
        const gap = {
          at: markedAt,
          reason: 'archive-pruned',
          detail: pruneReason,
          pruneReason,
          directoryName: entry.directoryName,
        };
        const operationKey = gapOperationKey({
          projectKey: session.projectKey,
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          gap,
        });
        if (this.#operationApplied(operationKey) !== null) continue;
        this.#commitJournal({
          t: 'gap',
          operationKey,
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          updatedAt: markedAt,
          gap,
          event: {
            kind: 'gap',
            at: markedAt,
            generation: round.generation,
            detail: 'archive-pruned',
            pruneReason,
            directoryName: entry.directoryName,
          },
        });
        marked += 1;
      }
    }
    return marked;
  }

  /** 读归档失败时补记一次缺口（幂等）。 */
  markArchiveMissing({ devSessionId, roundId, reason = 'log-missing', at = undefined } = {}) {
    this.#assertWritable('markArchiveMissing');
    const session = this.#sessions.get(devSessionId);
    if (session === undefined) return false;
    const location = this.#roundById.get(roundId);
    if (location === undefined || location.devSessionId !== session.devSessionId) return false;
    const round = location.round;
    if (round.archive === null) return false;
    if (round.gaps.some((gap) => gap.reason === 'archive-pruned' || gap.reason === 'archive-missing')) return false;
    const markedAt = Number.isFinite(at) ? at : this.#now();
    const gap = {
      at: markedAt,
      reason: 'archive-missing',
      detail: reason,
      pruneReason: null,
      directoryName: round.archive.directoryName ?? null,
    };
    const operationKey = gapOperationKey({
      projectKey: session.projectKey,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
      gap,
    });
    if (this.#operationApplied(operationKey) !== null) return false;
    this.#commitJournal({
      t: 'gap',
      operationKey,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
      updatedAt: markedAt,
      gap,
      event: {
        kind: 'gap',
        at: markedAt,
        generation: round.generation,
        detail: 'archive-missing',
        pruneReason: null,
        directoryName: round.archive.directoryName ?? null,
        errorCode: reason,
      },
    });
    return true;
  }

  /** 维护入口：把当前内存快照原子写入主文件并清空增量日志（压缩）。 */
  compact() {
    this.#assertWritable('compact');
    if (this.#filePath === null) return false;
    return this.#withWriteLock('compact', () => {
      try {
        this.#writeSnapshotVerified();
        this.#retireCoveredJournal();
        this.#journalTailUncommitted = false;
      } catch (error) {
        const reason = error instanceof PersistentSessionError && error.details?.cause === 'snapshot-verify-failed'
          ? 'snapshot-verify-failed'
          : 'snapshot-write-failed';
        this.#setDegraded(reason, '快照落盘/验真失败，已保留原件并禁止后续写入');
        throw error instanceof PersistentSessionError
          ? error
          : new PersistentSessionError('session/persistent-save-failed', '持久会话快照写入失败', {
            cause: typeof error?.code === 'string' ? error.code : 'snapshot-write-failed',
          });
      }
      return true;
    });
  }

  /* ─────────────────────────── 内部：读/摘要/索引 ─────────────────────────── */

  #visible(session, scope) {
    if (scope === null || scope === undefined) return true;
    return entryVisible({ projectKey: session.projectKey, dshSessionId: session.lastDshSessionId ?? null }, scope);
  }

  #objectMapKey(projectKey, objectKey) {
    return `${projectKey}\u0000${objectKey}`;
  }

  #registerSession(session) {
    this.#sessions.set(session.devSessionId, session);
    this.#nextSessionMemberSeq += 1;
    this.#sessionMemberSeq.set(session.devSessionId, this.#nextSessionMemberSeq);
    this.#indexObject(session);
  }

  #indexObject(session) {
    const key = this.#objectMapKey(session.projectKey, session.objectKey);
    let ids = this.#objects.get(key);
    if (ids === undefined) {
      ids = new Set();
      this.#objects.set(key, ids);
    }
    ids.add(session.devSessionId);
  }

  #objectSessions(projectKey, objectKey) {
    const ids = this.#objects.get(this.#objectMapKey(projectKey, objectKey));
    if (ids === undefined) return [];
    return [...ids].map((id) => this.#sessions.get(id)).filter((session) => session !== undefined);
  }

  #objectTopicCount(projectKey, objectKey) {
    return this.#objects.get(this.#objectMapKey(projectKey, objectKey))?.size ?? 1;
  }

  #findDefault(projectKey, objectKey) {
    return this.#objectSessions(projectKey, objectKey).find((session) => session.isDefault === true);
  }

  #activateRound(session, round) {
    let ids = this.#activeBySession.get(session.devSessionId);
    if (ids === undefined) {
      ids = new Set();
      this.#activeBySession.set(session.devSessionId, ids);
    }
    ids.add(round.roundId);
    let runtimeIds = this.#activeByRuntime.get(round.runtimeSessionId);
    if (runtimeIds === undefined) {
      runtimeIds = new Set();
      this.#activeByRuntime.set(round.runtimeSessionId, runtimeIds);
    }
    runtimeIds.add(round.roundId);
  }

  #deactivateRound(session, round) {
    const ids = this.#activeBySession.get(session.devSessionId);
    if (ids !== undefined) {
      ids.delete(round.roundId);
      if (ids.size === 0) this.#activeBySession.delete(session.devSessionId);
    }
    const runtimeIds = this.#activeByRuntime.get(round.runtimeSessionId);
    if (runtimeIds !== undefined) {
      runtimeIds.delete(round.roundId);
      if (runtimeIds.size === 0) this.#activeByRuntime.delete(round.runtimeSessionId);
    }
  }

  #indexRound(session, round) {
    this.#roundById.set(round.roundId, { devSessionId: session.devSessionId, round });
    const directoryName = round.archive?.directoryName;
    if (typeof directoryName === 'string' && directoryName !== '') {
      let ids = this.#roundsByArchiveDirectory.get(directoryName);
      if (ids === undefined) {
        ids = new Set();
        this.#roundsByArchiveDirectory.set(directoryName, ids);
      }
      ids.add(round.roundId);
    }
    if (round.gaps.length > 0) {
      let gapEntries = this.#gapsBySession.get(session.devSessionId);
      if (gapEntries === undefined) {
        gapEntries = [];
        this.#gapsBySession.set(session.devSessionId, gapEntries);
      }
      for (const gap of round.gaps) gapEntries.push({ roundId: round.roundId, gap });
    }
    if (round.state === 'active') this.#activateRound(session, round);
  }

  #findActiveRound({ devSessionId = null, runtimeSessionId = null, projectKey = null } = {}) {
    if (typeof runtimeSessionId === 'string' && runtimeSessionId !== '') {
      const ids = this.#activeByRuntime.get(runtimeSessionId);
      if (ids === undefined) return null;
      let found = null;
      for (const roundId of ids) {
        const location = this.#roundById.get(roundId);
        if (location === undefined) continue;
        if (typeof devSessionId === 'string' && devSessionId !== '' && location.devSessionId !== devSessionId) continue;
        const session = this.#sessions.get(location.devSessionId);
        if (session === undefined) continue;
        if (projectKey !== null && session.projectKey !== projectKey) continue;
        if (location.round.state !== 'active') continue;
        found = { session, round: location.round };
      }
      return found;
    }
    const candidates = typeof devSessionId === 'string' && devSessionId !== ''
      ? [this.#sessions.get(devSessionId)].filter((session) => session !== undefined)
      : [...this.#sessions.values()];
    for (const session of candidates) {
      if (projectKey !== null && session.projectKey !== projectKey) continue;
      const ids = this.#activeBySession.get(session.devSessionId);
      if (ids === undefined) continue;
      let found = null;
      for (const roundId of ids) {
        const location = this.#roundById.get(roundId);
        if (location === undefined || location.round.state !== 'active') continue;
        found = { session, round: location.round };
      }
      if (found !== null) return found;
    }
    return null;
  }

  #metaOf(session) {
    return {
      devSessionId: session.devSessionId,
      projectKey: session.projectKey,
      objectKey: session.objectKey,
      topicId: session.topicId,
      topicName: session.topicName ?? null,
      isDefault: session.isDefault === true,
      identityKind: session.identityKind,
      identityTrusted: session.identityTrusted !== false,
      role: session.role,
      targetDeviceId: session.targetDeviceId ?? null,
      executionHostId: session.executionHostId ?? null,
      name: session.name,
      display: session.display !== null && typeof session.display === 'object' ? { ...session.display } : {},
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      lastDshSessionId: session.lastDshSessionId ?? null,
      gapCount: Number.isInteger(session.gapCount) ? session.gapCount : 0,
    };
  }

  #sessionFromMeta(meta) {
    const role = ROLES.includes(meta?.role) ? meta.role : 'serial';
    const isDefault = meta?.isDefault === true;
    return {
      devSessionId: meta.devSessionId,
      projectKey: meta.projectKey,
      objectKey: meta.objectKey,
      topicId: meta.topicId,
      topicName: meta.topicName ?? null,
      isDefault,
      identityKind: meta.identityKind,
      identityTrusted: meta.identityTrusted !== false,
      role,
      targetDeviceId: meta.targetDeviceId ?? null,
      executionHostId: meta.executionHostId ?? null,
      name: typeof meta.name === 'string' && meta.name.trim() !== ''
        ? meta.name.trim()
        : (isDefault ? '默认会话' : (meta.topicName ?? '未命名主题')),
      display: meta.display !== null && typeof meta.display === 'object' ? { ...meta.display } : {},
      createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt : 0,
      updatedAt: Number.isFinite(meta.updatedAt) ? meta.updatedAt : (Number.isFinite(meta.createdAt) ? meta.createdAt : 0),
      lastDshSessionId: typeof meta.lastDshSessionId === 'string' ? meta.lastDshSessionId : null,
      gapCount: Number.isInteger(meta.gapCount) && meta.gapCount >= 0 ? meta.gapCount : 0,
      rounds: [],
      operations: [],
    };
  }

  #applySessionMetaPatch(session, patch) {
    if (patch === null || patch === undefined || typeof patch !== 'object') return;
    for (const key of SESSION_META_KEYS) {
      if (!Object.hasOwn(patch, key)) continue;
      if (key === 'display') {
        session.display = patch.display !== null && typeof patch.display === 'object' ? { ...patch.display } : {};
      } else if (key === 'gapCount') {
        session.gapCount = Number.isInteger(patch.gapCount) && patch.gapCount >= 0 ? patch.gapCount : session.gapCount;
      } else if (key === 'isDefault') {
        session.isDefault = patch.isDefault === true;
      } else if (key === 'identityTrusted') {
        session.identityTrusted = patch.identityTrusted !== false;
      } else {
        session[key] = patch[key];
      }
    }
  }

  #cloneSessionBounded(session, roundLimit = CARD_ROUND_LIMIT) {
    const limit = Number.isInteger(roundLimit) && roundLimit >= 0 ? roundLimit : CARD_ROUND_LIMIT;
    const total = session.rounds.length;
    const rounds = (limit === 0 ? [] : session.rounds.slice(-limit)).map((round) => clone(round));
    const allOperations = Array.isArray(session.operations) ? session.operations : [];
    const operations = allOperations.slice(-CARD_OPERATION_LIMIT).map((operation) => clone(operation));
    return {
      ...this.#metaOf(session),
      roundCount: total,
      roundsTruncated: total > rounds.length,
      rounds,
      operationCount: allOperations.length,
      operationsTruncated: allOperations.length > operations.length,
      operations,
    };
  }

  #summary(session) {
    const rounds = session.rounds;
    const total = rounds.length;
    const latestRound = total > 0 ? rounds[total - 1] : null;
    const activeIds = this.#activeBySession.get(session.devSessionId);
    const activeRounds = [];
    if (activeIds !== undefined) {
      for (const roundId of activeIds) {
        const location = this.#roundById.get(roundId);
        if (location !== undefined && location.round.state === 'active') activeRounds.push(location.round);
      }
    }
    const boundedActive = activeRounds.slice(-CARD_RUN_ID_LIMIT);
    const runIds = rounds.slice(-CARD_RUN_ID_LIMIT).map((round) => round.roundId);
    const gapEntries = this.#gapsBySession.get(session.devSessionId) ?? [];
    const gapCount = gapEntries.length;
    const gaps = gapEntries.slice(-CARD_GAP_LIMIT).map(({ roundId, gap }) => ({ roundId, ...gap }));
    const operationCounts = operationCountByRoundOf(session);
    const allOperations = Array.isArray(session.operations) ? session.operations : [];
    const operations = allOperations.slice(-CARD_OPERATION_LIMIT).map((operation) => clone(operation));
    const latestSummary = latestRound === null
      ? null
      : persistentRoundSummary(latestRound, operationCounts.get(latestRound.roundId) ?? 0);
    return {
      ...this.#metaOf(session),
      objectTopicCount: this.#objectTopicCount(session.projectKey, session.objectKey),
      roundCount: total,
      latestRoundId: latestSummary?.roundId ?? null,
      latestRoundNumber: latestSummary?.roundNumber ?? total,
      latest: latestSummary,
      activeRoundId: boundedActive.length > 0 ? boundedActive[boundedActive.length - 1].roundId : null,
      activeRoundIds: boundedActive.map((round) => round.roundId),
      activeRounds: boundedActive.map((round) => persistentRoundSummary(round, operationCounts.get(round.roundId) ?? 0)),
      runIds,
      runIdsTruncated: total > runIds.length,
      gaps,
      gapsTruncated: gapCount > gaps.length,
      gapCount,
      operationCount: allOperations.length,
      operationsTruncated: allOperations.length > operations.length,
      operations,
      latestOperation: operations.length > 0 ? operations[operations.length - 1] : null,
    };
  }

  /* ─────────────────────────── 内部：持久化（增量日志 + 原子快照） ─────────────────────────── */

  #commitJournal(fields) {
    const { operationKey: providedOperationKey, ...entryFields } = fields;
    // 只接受上层显式构造的可信操作键；绝不从事件内容/时间戳推断去重键。
    const operationKey = isTrustedOperationKey(providedOperationKey) ? providedOperationKey : null;
    const entry = this.#withWriteLock(`commit:${fields.t}`, () => {
      const priorOperation = this.#operationApplied(operationKey);
      if (priorOperation !== null) {
        return {
          v: JOURNAL_VERSION,
          seq: Number.isInteger(priorOperation.seq) ? priorOperation.seq : this.#seq,
          ...entryFields,
          ...operationKey !== null ? { operationKey } : {},
          deduplicated: true,
        };
      }
      if (this.#filePath !== null) {
        if (this.#journalTailUncommitted) {
          try {
            this.#writeSnapshotVerified();
            this.#retireCoveredJournal();
            this.#journalTailUncommitted = false;
          } catch (error) {
            const reason = error instanceof PersistentSessionError && error.details?.cause === 'snapshot-verify-failed'
              ? 'snapshot-verify-failed'
              : 'snapshot-write-failed';
            this.#setDegraded(reason, '隔离坏尾后写新快照失败，已保留原件并禁止后续写入');
            throw error instanceof PersistentSessionError
              ? error
              : new PersistentSessionError('session/persistent-save-failed', '持久会话快照写入失败', {
                cause: typeof error?.code === 'string' ? error.code : 'snapshot-write-failed',
              });
          }
        }
        if (!this.#fs.existsSync(this.#filePath)) {
          this.#setDegraded('snapshot-history-missing', '主快照缺失，禁止把现有库当新库重新初始化');
          throw new PersistentSessionError(
            'session/persistent-degraded',
            '持久会话主快照缺失，已保留原件并禁止写入',
            { degraded: true, reason: 'snapshot-history-missing', operation: fields.t },
          );
        }
      }
      const seq = this.#seq + 1;
      const nextEntry = {
        v: JOURNAL_VERSION,
        seq,
        ...entryFields,
        ...operationKey !== null ? { operationKey } : {},
      };
      // 串行写锁内：完整写含换行记录并同步落盘成功后，才发布序号、内存状态并返回成功。
      if (this.#filePath !== null) this.#appendJournal(nextEntry);
      let applied = false;
      let applyError = null;
      try {
        applied = this.#applyJournalEntry(nextEntry);
      } catch (error) {
        applyError = error;
      }
      this.#seq = seq;
      if (!applied) {
        const details = {
          cause: 'journal-apply-failed',
          reason: 'journal-apply-failed',
          degraded: true,
          operation: fields.t,
          sequence: seq,
          ...applyError instanceof Error ? { detail: applyError.message } : {},
        };
        this.#setDegraded('journal-apply-failed', '增量记录应用失败，已保留原件并禁止后续写入', details);
        throw new PersistentSessionError('session/persistent-save-failed', '持久会话增量记录无法应用', details);
      }
      this.#rememberOperation(operationKey, nextEntry);
      return nextEntry;
    });
    if (entry?.deduplicated !== true && this.#filePath !== null
      && this.#journalBytes >= this.#compactThresholdBytes) {
      try {
        this.compact();
      } catch {
        // 压缩失败已置降级且保留原件；本次增量已落日志，后续写入会被降级拒绝。
      }
    }
    return entry;
  }

  #appendJournal(entry) {
    const line = `${this.#journalNeedsSeparator ? '\n' : ''}${JSON.stringify(entry)}\n`;
    const buffer = Buffer.from(line, 'utf8');
    let fd = null;
    let stage = 'open';
    let partialBytes = 0;
    try {
      this.#fs.mkdirSync(dirname(this.#filePath), { recursive: true });
      fd = this.#fs.openSync(this.#journalPath, 'a', 0o600);
      stage = 'write';
      const written = this.#fs.writeSync(fd, buffer, 0, buffer.length, null);
      if (!Number.isInteger(written) || written <= 0 || written !== buffer.length) {
        if (Number.isInteger(written) && written > 0) partialBytes = written;
        const error = new Error(`partial journal write ${partialBytes}/${buffer.length}`);
        error.code = 'EIO';
        throw error;
      }
      // 整行（含换行）已完整写入；同步落盘成功前不得发布序号/内存/成功回包。
      stage = 'fsync';
      this.#fs.fsyncSync(fd);
      stage = 'close';
      this.#fs.closeSync(fd);
      fd = null;
    } catch (error) {
      if (fd !== null) {
        try {
          this.#fs.closeSync(fd);
        } catch {
          // 失败收尾关闭错误不覆盖原始故障；原件保持故障时字节。
        }
      }
      // 整行写盘后 fsync/close 失败时，日志实际占用已增长但尚未确认提交：
      // 能 stat 到实占就按实占预警（而非守住旧值 0），不能则明确标示不确定。
      const actualJournalBytes = this.#actualFileBytes(this.#journalPath);
      if (actualJournalBytes !== null) {
        this.#journalBytes = actualJournalBytes;
        this.#journalUncertain = false;
      } else {
        this.#journalUncertain = true;
      }
      const reason = stage === 'fsync'
        ? 'journal-sync-failed'
        : (stage === 'close' ? 'journal-close-failed' : 'journal-write-failed');
      const message = stage === 'fsync'
        ? '持久会话增量日志同步落盘失败，已冻结该库并禁止同进程盲重试'
        : (stage === 'close'
          ? '持久会话增量日志关闭提交结果不明，已冻结该库并禁止同进程盲重试'
          : '持久会话增量日志写入失败（可能部分写入），已冻结该库并禁止同进程盲重试');
      const details = {
        cause: reason,
        reason,
        degraded: true,
        operation: entry.t,
        sequence: entry.seq,
        stage,
        ...partialBytes > 0 ? { partialBytes } : {},
        ...typeof error?.code === 'string' ? { errorCode: error.code } : {},
      };
      // 在写锁释放前先置故障态：排队与后续写入/压缩/清理全部拒绝。
      this.#setDegraded(reason, message, details);
      throw new PersistentSessionError('session/persistent-save-failed', message, details);
    }
    this.#journalBytes = this.#actualFileBytes(this.#journalPath) ?? (this.#journalBytes + buffer.length);
    this.#journalUncertain = false;
    this.#journalNeedsSeparator = false;
  }

  /** 仅在新快照已持久落盘并验真之后调用：退役被新快照覆盖的旧日志；失败则降级并停写。 */
  #retireCoveredJournal() {
    if (this.#journalPath === null) return;
    try {
      if (this.#fs.existsSync(this.#journalPath)) this.#fs.unlinkSync(this.#journalPath);
    } catch (error) {
      this.#setDegraded('journal-retire-failed', '新快照已验真但旧增量日志退役失败，已保留原件并禁止继续写入', {
        errorCode: typeof error?.code === 'string' ? error.code : null,
      });
      throw new PersistentSessionError('session/persistent-save-failed', '旧增量日志退役失败，已保留原件并停止写入', {
        cause: 'journal-retire-failed',
        reason: 'journal-retire-failed',
        degraded: true,
      });
    }
    this.#journalBytes = 0;
    this.#journalUncertain = false;
    this.#journalNeedsSeparator = false;
    this.#journalTailUncommitted = false;
  }

  #renameSnapshotWithRetry(temporary, target) {
    let lastError = null;
    for (let attempt = 0; attempt < SNAPSHOT_RENAME_ATTEMPTS; attempt += 1) {
      try {
        this.#fs.renameSync(temporary, target);
        return;
      } catch (error) {
        lastError = error;
        if (attempt + 1 < SNAPSHOT_RENAME_ATTEMPTS) sleepSync(SNAPSHOT_RENAME_RETRY_MS);
      }
    }
    throw lastError ?? new Error('rename failed');
  }

  /**
   * 原子快照替换：临时文件 + 写盘 + fsync + 读回验真 + 原子 rename + 落盘后复核。
   * 失败只清理临时文件，绝不 unlink 唯一有效的旧主文件；旧版本继续可读。
   */
  #writeSnapshotVerified() {
    if (this.#filePath === null) return;
    this.#fs.mkdirSync(dirname(this.#filePath), { recursive: true });
    const operations = [...this.#operationIndex.values()].map((operation) => ({
      key: operation.key,
      seq: Number.isInteger(operation.seq) ? operation.seq : 0,
      t: operation.t,
      devSessionId: operation.devSessionId ?? null,
      roundId: operation.roundId ?? null,
    }));
    const document = {
      version: PERSISTENT_SESSIONS_VERSION,
      seq: this.#seq,
      sessions: [...this.#sessions.values()],
      ...operations.length > 0 ? { operations } : {},
    };
    const problem = snapshotDocumentProblem(document, {
      requireV2: true,
      expectedSeq: this.#seq,
      expectedSessionCount: this.#sessions.size,
    });
    if (problem !== null) {
      throw new PersistentSessionError('session/persistent-save-failed', '待落盘快照结构校验失败', {
        cause: 'snapshot-verify-failed',
        detail: problem.message,
      });
    }
    const text = JSON.stringify(document, null, 2);
    const buffer = Buffer.from(text, 'utf8');
    const temporary = `${this.#filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    let fd = null;
    const verifyText = (path, stage) => {
      let readBack;
      try {
        readBack = this.#fs.readFileSync(path, 'utf8');
      } catch (error) {
        throw new PersistentSessionError('session/persistent-save-failed', '新快照验真读取失败', {
          cause: 'snapshot-verify-failed',
          stage,
          errorCode: typeof error?.code === 'string' ? error.code : null,
        });
      }
      if (readBack !== text) {
        throw new PersistentSessionError('session/persistent-save-failed', '新快照验真内容不一致', {
          cause: 'snapshot-verify-failed',
          stage,
        });
      }
      let parsed;
      try {
        parsed = JSON.parse(readBack);
      } catch {
        throw new PersistentSessionError('session/persistent-save-failed', '新快照验真 JSON 解析失败', {
          cause: 'snapshot-verify-failed',
          stage,
        });
      }
      const verifiedProblem = snapshotDocumentProblem(parsed, {
        requireV2: true,
        expectedSeq: this.#seq,
        expectedSessionCount: this.#sessions.size,
      });
      if (verifiedProblem !== null) {
        throw new PersistentSessionError('session/persistent-save-failed', '新快照验真结构不一致', {
          cause: 'snapshot-verify-failed',
          stage,
          detail: verifiedProblem.message,
        });
      }
    };
    try {
      fd = this.#fs.openSync(temporary, 'wx', 0o600);
      let offset = 0;
      while (offset < buffer.length) {
        const written = this.#fs.writeSync(fd, buffer, offset, buffer.length - offset, null);
        if (!Number.isInteger(written) || written <= 0) throw new Error('short snapshot write');
        offset += written;
      }
      this.#fs.fsyncSync(fd);
      this.#fs.closeSync(fd);
      fd = null;
      verifyText(temporary, 'temporary');
      this.#renameSnapshotWithRetry(temporary, this.#filePath);
      verifyText(this.#filePath, 'target');
      this.#snapshotBytes = buffer.length;
      this.#snapshotUncertain = false;
    } catch (error) {
      // rename 成功但目标验读失败时，主文件已被新快照替换：按实际占用预警，绝不继续报旧字节。
      const actualSnapshotBytes = this.#actualFileBytes(this.#filePath);
      if (actualSnapshotBytes !== null) {
        this.#snapshotBytes = actualSnapshotBytes;
        this.#snapshotUncertain = false;
      } else {
        this.#snapshotUncertain = true;
      }
      if (fd !== null) {
        try {
          this.#fs.closeSync(fd);
        } catch {
          // 临时句柄收尾失败不覆盖主错误。
        }
      }
      try {
        this.#fs.unlinkSync(temporary);
      } catch {
        // 临时文件可能未创建、已清理或已被 rename 移走；绝不触碰主文件。
      }
      throw error instanceof PersistentSessionError
        ? error
        : new PersistentSessionError('session/persistent-save-failed', '持久会话原子快照写入失败', {
          cause: typeof error?.code === 'string' ? error.code : 'snapshot-write-failed',
        });
    }
  }

  /* ─────────────────────────── 内部：日志应用（写入与重放同一路径） ─────────────────────────── */

  #applyJournalEntry(entry) {
    if (entry === null || typeof entry !== 'object' || typeof entry.t !== 'string') return false;
    if (entry.t === 'topic') return this.#applyTopicEntry(entry);
    if (entry.t === 'open') return this.#applyOpenEntry(entry);
    if (entry.t === 'attach') return this.#applyAttachEntry(entry);
    if (entry.t === 'state') return this.#applyStateEntry(entry);
    if (entry.t === 'end') return this.#applyEndEntry(entry);
    if (entry.t === 'gap') return this.#applyGapEntry(entry);
    if (entry.t === 'operation') return this.#applyOperationEntry(entry);
    return false;
  }

  #applyTopicEntry(entry) {
    if (typeof entry.devSessionId !== 'string' || entry.session === null || typeof entry.session !== 'object') return false;
    if (this.#sessions.has(entry.devSessionId)) return false;
    const session = this.#sessionFromMeta(entry.session);
    if (session.devSessionId !== entry.devSessionId) return false;
    this.#registerSession(session);
    return true;
  }

  #applyOpenEntry(entry) {
    const devSessionId = entry.devSessionId;
    if (typeof devSessionId !== 'string' || devSessionId === '') return false;
    let session = this.#sessions.get(devSessionId);
    if (session === undefined) {
      if (entry.session === null || typeof entry.session !== 'object') return false;
      session = this.#sessionFromMeta(entry.session);
      if (session.devSessionId !== devSessionId) return false;
      this.#registerSession(session);
    } else {
      this.#applySessionMetaPatch(session, entry.session ?? entry.metaPatch);
    }
    if (entry.round === null || typeof entry.round !== 'object') return false;
    if (typeof entry.round.roundId !== 'string' || this.#roundById.has(entry.round.roundId)) return false;
    const round = normalizeRound(entry.round, {
      session: { devSessionId: session.devSessionId, role: session.role, createdAt: session.createdAt },
      projectKey: session.projectKey,
      topicId: session.topicId,
    });
    round.devSessionId = session.devSessionId;
    round.projectKey = session.projectKey;
    round.topicId = session.topicId;
    if (!Number.isInteger(round.roundNumber) || round.roundNumber < 1) {
      round.roundNumber = session.rounds.length + 1;
    }
    session.rounds.push(round);
    this.#indexRound(session, round);
    return true;
  }

  #findRoundForEntry(entry) {
    const location = this.#roundById.get(entry.roundId);
    if (location === undefined || location.devSessionId !== entry.devSessionId) return null;
    const session = this.#sessions.get(location.devSessionId);
    if (session === undefined) return null;
    return { session, round: location.round };
  }

  #applyAttachEntry(entry) {
    const found = this.#findRoundForEntry(entry);
    if (found === null) return false;
    const { session, round } = found;
    addOperator(round, entry.operator, entry.actionName ?? 'attached', entry.at);
    const event = entry.event ?? {};
    appendEvent(round, {
      kind: typeof event.kind === 'string' ? event.kind : 'attached',
      at: Number.isFinite(event.at) ? event.at : entry.at,
      generation: Number.isInteger(event.generation) ? event.generation : round.generation,
      operator: cleanOperatorInput(entry.operator),
      detail: event.detail ?? null,
    });
    session.updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : entry.at;
    return true;
  }

  #applyStateEntry(entry) {
    const found = this.#findRoundForEntry(entry);
    if (found === null) return false;
    const { session, round } = found;
    if (Number.isInteger(entry.generation)) round.generation = entry.generation;
    if (Number.isInteger(entry.reconnects)) round.reconnects = entry.reconnects;
    round.disconnectedAt = Number.isFinite(entry.disconnectedAt) ? entry.disconnectedAt : null;
    round.connected = entry.connected === true;
    if (entry.event !== null && entry.event !== undefined) {
      appendEvent(round, {
        kind: entry.event.kind,
        at: entry.event.at,
        generation: Number.isInteger(entry.event.generation) ? entry.event.generation : round.generation,
        detail: entry.event.detail ?? null,
      });
    }
    session.updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : round.generation;
    return true;
  }

  #applyEndEntry(entry) {
    const found = this.#findRoundForEntry(entry);
    if (found === null) return false;
    const { session, round } = found;
    round.state = 'closed';
    round.closedAt = entry.closedAt;
    round.closeReason = entry.closeReason;
    round.disconnectedAt = null;
    if (Number.isInteger(entry.generation)) round.generation = entry.generation;
    if (entry.operatorInput !== null && entry.operatorInput !== undefined) {
      addOperator(round, entry.operatorInput, 'close', entry.closedAt);
    }
    const event = entry.event ?? {};
    appendEvent(round, {
      kind: typeof event.kind === 'string' ? event.kind : 'closed',
      at: Number.isFinite(event.at) ? event.at : entry.closedAt,
      generation: Number.isInteger(event.generation) ? event.generation : round.generation,
      operator: cleanOperatorInput(entry.operatorInput),
      detail: event.detail ?? null,
    });
    session.updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : entry.closedAt;
    this.#deactivateRound(session, round);
    return true;
  }

  #applyOperationEntry(entry) {
    if (typeof entry.devSessionId !== 'string' || entry.operation === null || typeof entry.operation !== 'object') return false;
    const session = this.#sessions.get(entry.devSessionId);
    if (session === undefined) return false;
    const operation = normalizeOperationRecord(entry.operation);
    if (operation === null) return false;
    if (operation.roundId !== null) {
      const location = this.#roundById.get(operation.roundId);
      if (location === undefined || location.devSessionId !== session.devSessionId) return false;
      operation.roundId = location.round.roundId;
    }
    if (operation.runtimeSessionId === null && operation.roundId !== null) {
      const location = this.#roundById.get(operation.roundId);
      operation.runtimeSessionId = location?.round.runtimeSessionId ?? null;
    }
    session.operations.push(operation);
    if (operation.roundId !== null) {
      const location = this.#roundById.get(operation.roundId);
      const round = location.round;
      const eventOperator = operation.actor === null ? null : {
        actor: operation.actor,
        kind: operation.actorKind,
        agent: operation.agent,
        clientId: operation.clientId,
      };
      appendEvent(round, {
        kind: operation.kind,
        at: operation.at,
        generation: round.generation,
        operator: eventOperator,
        detail: operation.detail,
        extra: {
          operationId: operation.operationId,
          operationState: operation.state,
        },
      });
    }
    session.updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : operation.at;
    return true;
  }

  #applyGapEntry(entry) {
    const found = this.#findRoundForEntry(entry);
    if (found === null) return false;
    const { session, round } = found;
    if (entry.gap !== null && typeof entry.gap === 'object') {
      round.gaps.push({ ...entry.gap });
      let gapEntries = this.#gapsBySession.get(session.devSessionId);
      if (gapEntries === undefined) {
        gapEntries = [];
        this.#gapsBySession.set(session.devSessionId, gapEntries);
      }
      gapEntries.push({ roundId: round.roundId, gap: { ...entry.gap } });
    }
    const event = entry.event ?? {};
    const { kind, at, generation, detail, ...extra } = event;
    appendEvent(round, {
      kind: typeof kind === 'string' ? kind : 'gap',
      at: Number.isFinite(at) ? at : entry.updatedAt,
      generation: Number.isInteger(generation) ? generation : round.generation,
      detail: detail ?? null,
      extra,
    });
    session.updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : (Number.isFinite(at) ? at : this.#now());
    session.gapCount = (Number.isInteger(session.gapCount) ? session.gapCount : 0) + 1;
    return true;
  }

  /* ─────────────────────────── 内部：加载/迁移 ─────────────────────────── */

  #buildSessionsFromSnapshot(document, now) {
    const version = Number.isInteger(document.version) ? document.version : 1;
    let changed = version !== PERSISTENT_SESSIONS_VERSION;
    const sessions = [];
    const defaultObjects = new Set();
    for (const raw of document.sessions) {
      const projectKey = raw.projectKey.trim();
      const explicitObjectKey = typeof raw.objectKey === 'string' && raw.objectKey !== '';
      const objectKey = explicitObjectKey
        ? raw.objectKey
        : `legacy:${raw.devSessionId}`;
      const role = ROLES.includes(raw.role) ? raw.role : 'serial';
      const hasTopicFields = typeof raw.topicId === 'string';
      const hasExplicitTopicId = typeof raw.topicId === 'string' && raw.topicId !== '';
      const objectIdKey = `${projectKey}\u0000${objectKey}`;
      let isDefault;
      let topicId;
      let topicName;
      if (typeof raw.isDefault === 'boolean') {
        isDefault = raw.isDefault;
        topicId = hasExplicitTopicId
          ? raw.topicId
          : (isDefault ? 'default' : `legacy:${raw.devSessionId}`);
        topicName = isDefault
          ? (typeof raw.topicName === 'string' && raw.topicName !== '' ? raw.topicName : null)
          : (typeof raw.topicName === 'string' ? raw.topicName : (raw.name ?? null));
        if (!hasTopicFields) changed = true;
      } else if (hasExplicitTopicId) {
        // 旧数据若已显式写出 topicId/topicName（未带 isDefault），必须原样保留身份映射：
        // 不擅自改 default、不把它并进默认会话，也不清空原主题名。
        // 其中显式 topicId:"default" 的旧默认主题名是用户数据，同样保留而非写空。
        isDefault = raw.topicId === 'default';
        topicId = raw.topicId;
        const explicitTopicName = typeof raw.topicName === 'string' && raw.topicName !== ''
          ? raw.topicName
          : null;
        topicName = isDefault
          ? explicitTopicName
          : (explicitTopicName
            ?? (typeof raw.name === 'string' && raw.name !== '' ? raw.name : null));
        changed = true;
      } else {
        isDefault = !defaultObjects.has(objectIdKey);
        topicId = isDefault ? 'default' : `legacy:${raw.devSessionId}`;
        topicName = isDefault
          ? null
          : (typeof raw.topicName === 'string' && raw.topicName !== '' ? raw.topicName : (typeof raw.name === 'string' ? raw.name : null));
        changed = true;
      }
      if (isDefault) defaultObjects.add(objectIdKey);
      const hasIdentityKind = typeof raw.identityKind === 'string' && raw.identityKind !== '';
      const hasIdentityTrusted = typeof raw.identityTrusted === 'boolean';
      if (!hasIdentityKind || !hasIdentityTrusted) changed = true;
      const sessionStub = {
        devSessionId: raw.devSessionId,
        role,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now,
      };
      let rounds;
      try {
        rounds = raw.rounds.map((round) => normalizeRound(round, { session: sessionStub, projectKey, topicId }));
      } catch (error) {
        return { ok: false, reason: 'snapshot-invalid', message: `快照轮次归一化失败：${error instanceof Error ? error.message : String(error)}` };
      }
      for (let index = 0; index < rounds.length; index += 1) {
        if (!Number.isInteger(rounds[index].roundNumber) || rounds[index].roundNumber < 1) {
          rounds[index].roundNumber = index + 1;
          changed = true;
        }
      }
      const operations = [];
      for (const operation of Array.isArray(raw.operations) ? raw.operations : []) {
        const normalizedOperation = normalizeOperationRecord(operation);
        if (normalizedOperation === null) {
          return { ok: false, reason: 'snapshot-invalid', message: `快照会话 ${raw.devSessionId} 的 operation 无法归一化` };
        }
        if (normalizedOperation.roundId !== null
          && !rounds.some((round) => round.roundId === normalizedOperation.roundId)) {
          return { ok: false, reason: 'snapshot-invalid', message: `快照会话 ${raw.devSessionId} 的 operation 指向不存在轮次` };
        }
        operations.push(normalizedOperation);
      }
      const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : now;
      const computedGapCount = rounds.reduce((sum, round) => sum + round.gaps.length, 0);
      const gapCount = Number.isInteger(raw.gapCount) && raw.gapCount >= 0 ? raw.gapCount : computedGapCount;
      if (!Number.isInteger(raw.gapCount)) changed = true;
      sessions.push({
        devSessionId: raw.devSessionId,
        projectKey,
        objectKey,
        topicId,
        topicName,
        isDefault,
        identityKind: hasIdentityKind
          ? raw.identityKind
          : legacyIdentityKindOf(objectKey, role, explicitObjectKey),
        identityTrusted: hasIdentityTrusted ? raw.identityTrusted : false,
        role,
        targetDeviceId: raw.targetDeviceId ?? null,
        executionHostId: raw.executionHostId ?? null,
        name: typeof raw.name === 'string' && raw.name.trim() !== ''
          ? raw.name.trim()
          : (isDefault ? '默认会话' : (topicName ?? '未命名主题')),
        display: raw.display !== null && typeof raw.display === 'object' ? { ...raw.display } : {},
        createdAt,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt,
        lastDshSessionId: typeof raw.lastDshSessionId === 'string' ? raw.lastDshSessionId : null,
        gapCount,
        rounds,
        operations,
      });
    }
    return {
      ok: true,
      sessions,
      baseSeq: Number.isInteger(document.seq) && document.seq >= 0 ? document.seq : 0,
      changed,
    };
  }

  #load() {
    if (this.#filePath === null) return;
    const now = this.#now();
    let snapshotExists = false;
    let journalExists = false;
    try {
      snapshotExists = this.#fs.existsSync(this.#filePath);
    } catch (error) {
      this.#capLoadAccounting(false, false);
      this.#setDegraded('snapshot-read-failed', '检查持久快照失败，已保留原件并禁止写入', {
        errorCode: typeof error?.code === 'string' ? error.code : null,
      });
      return;
    }
    try {
      journalExists = this.#fs.existsSync(this.#journalPath);
    } catch (error) {
      this.#capLoadAccounting(false, false);
      this.#setDegraded('journal-read-failed', '检查持久日志失败，已保留原件并禁止写入', {
        errorCode: typeof error?.code === 'string' ? error.code : null,
      });
      return;
    }

    // 仅当快照与日志都不存在（确认是新库）才允许初始化。
    if (!snapshotExists && !journalExists) {
      this.#capLoadAccounting(false, false);
      this.#seq = 0;
      try {
        this.#writeSnapshotVerified();
        this.#retireCoveredJournal();
      } catch (error) {
        const reason = error instanceof PersistentSessionError && error.details?.cause === 'snapshot-verify-failed'
          ? 'snapshot-verify-failed'
          : 'snapshot-write-failed';
        this.#setDegraded(reason, '新库初始化快照写入/验真失败，已保留原件并禁止写入');
      }
      return;
    }
    if (!snapshotExists && journalExists) {
      this.#capLoadAccounting(false, false);
      this.#setDegraded('journal-history-missing', '只有增量日志而缺少主快照（历史缺件），已保留原件并禁止写入');
      return;
    }

    let snapshotText;
    try {
      snapshotText = this.#fs.readFileSync(this.#filePath, 'utf8');
      this.#snapshotBytes = Buffer.byteLength(snapshotText, 'utf8');
      this.#snapshotUncertain = false;
    } catch (error) {
      this.#capLoadAccounting(false, false);
      this.#setDegraded('snapshot-read-failed', '读取持久快照失败，已保留原件并禁止写入', {
        errorCode: typeof error?.code === 'string' ? error.code : null,
      });
      return;
    }
    let snapshotDocument;
    try {
      snapshotDocument = JSON.parse(snapshotText);
    } catch {
      this.#capLoadAccounting(true, false);
      this.#setDegraded('snapshot-corrupt', '持久快照 JSON 解析失败，已保留原件并禁止写入');
      return;
    }
    const snapshotProblem = snapshotDocumentProblem(snapshotDocument);
    if (snapshotProblem !== null) {
      this.#capLoadAccounting(true, false);
      this.#setDegraded(snapshotProblem.reason, snapshotProblem.message);
      return;
    }
    const built = this.#buildSessionsFromSnapshot(snapshotDocument, now);
    if (!built.ok) {
      this.#capLoadAccounting(true, false);
      this.#setDegraded(built.reason, built.message);
      return;
    }
    for (const session of built.sessions) {
      this.#registerSession(session);
      for (const round of session.rounds) this.#indexRound(session, round);
    }
    const baseSeq = built.baseSeq;
    if (Array.isArray(snapshotDocument.operations)) {
      for (const operation of snapshotDocument.operations) {
        // 旧版（c7c48491 及更早）快照里的 operations 键由内容推导，不可信，直接忽略。
        if (!isTrustedOperationKey(operation.key)) continue;
        this.#storeOperationRecord(operation.key, operationIndexRecordOf(operation.key, operation));
      }
    }
    let changed = built.changed;
    let maxSeq = baseSeq;
    let tailSeqFloor = 0;
    let journalCoveredOnly = false;

    if (journalExists) {
      let journalText = null;
      try {
        journalText = this.#fs.readFileSync(this.#journalPath, 'utf8');
      } catch (error) {
        this.#capLoadAccounting(true, false);
        this.#setDegraded('journal-read-failed', '读取持久增量日志失败，已保留原件并禁止写入', {
          errorCode: typeof error?.code === 'string' ? error.code : null,
        });
      }
      if (this.#degraded === null && typeof journalText === 'string' && journalText !== '') {
        this.#journalBytes = Buffer.byteLength(journalText, 'utf8');
        this.#journalUncertain = false;
        const endsWithNewline = journalText.endsWith('\n');
        this.#journalNeedsSeparator = !endsWithNewline;
        const rawLines = journalText.split('\n');
        let tail = null;
        if (!endsWithNewline) tail = rawLines.pop();
        // 仅文件末尾没有换行终止符的残行可证未提交：逻辑隔离，但加载期不改动/不清理原件。
        this.#journalTailUncommitted = tail !== null && tail.length > 0;
        let journalSawEntry = false;
        let journalSawUncovered = false;
        if (this.#journalTailUncommitted) {
          // 未提交尾部若已带出 seq 字节，也抬高序号水位，后续写入绝不复用已落盘序号。
          const tailSeqMatch = /"seq"\s*:\s*(\d+)/.exec(tail);
          const tailSeq = tailSeqMatch === null ? null : Number(tailSeqMatch[1]);
          if (Number.isSafeInteger(tailSeq) && tailSeq > tailSeqFloor) tailSeqFloor = tailSeq;
        }
        for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
          const line = rawLines[lineIndex].trim();
          if (line === '') continue;
          journalSawEntry = true;
          let entry;
          try {
            entry = JSON.parse(line);
          } catch {
            this.#setDegraded('journal-corrupt', `增量日志第 ${lineIndex + 1} 行 JSON 损坏，已保留原件并禁止写入`, {
              line: lineIndex + 1,
            });
            break;
          }
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
            || entry.v !== JOURNAL_VERSION || !Number.isInteger(entry.seq) || entry.seq < 1
            || typeof entry.t !== 'string'
            || !['open', 'topic', 'attach', 'state', 'end', 'gap', 'operation'].includes(entry.t)
            || (entry.operationKey !== undefined
              && (typeof entry.operationKey !== 'string' || entry.operationKey === ''))) {
            this.#setDegraded('journal-corrupt', `增量日志第 ${lineIndex + 1} 行记录结构非法，已保留原件并禁止写入`, {
              line: lineIndex + 1,
            });
            break;
          }
          if (entry.seq <= baseSeq) {
            if (maxSeq > baseSeq) {
              this.#setDegraded('journal-boundary-unknown', '增量日志旧条目出现在新条目之后，提交边界不明', {
                line: lineIndex + 1,
              });
              break;
            }
            continue;
          }
          journalSawUncovered = true;
          if (entry.seq > maxSeq + 1) {
            this.#setDegraded('journal-history-missing',
              `增量日志缺少提交记录（期望 seq ${maxSeq + 1}，实际 ${entry.seq}），已保留原件并禁止写入`, {
                expected: maxSeq + 1,
                actual: entry.seq,
                line: lineIndex + 1,
              });
            break;
          }
          if (entry.seq <= maxSeq) {
            this.#setDegraded('journal-boundary-unknown', `增量日志 seq ${entry.seq} 重复或乱序，提交边界不明`, {
              line: lineIndex + 1,
            });
            break;
          }
          const entryOperationKey = isTrustedOperationKey(entry.operationKey) ? entry.operationKey : null;
          if (entryOperationKey !== null && this.#operationIndex.has(entryOperationKey)) {
            // 完整记录按稳定操作键去重：序号连续消费，但不重复应用已确认操作。
            maxSeq = entry.seq;
            continue;
          }
          if (!this.#applyJournalEntry(entry)) {
            this.#setDegraded('journal-history-missing', `增量日志 seq ${entry.seq} 无法应用（历史缺件），已保留原件并禁止写入`, {
              sequence: entry.seq,
              line: lineIndex + 1,
            });
            break;
          }
          this.#rememberOperation(entryOperationKey, entry);
          maxSeq = entry.seq;
        }
        if (this.#journalTailUncommitted) {
          // 即便尾部截断得连 seq 字段都没写全，也已占用过下一序号，重启后不得复用。
          tailSeqFloor = Math.max(tailSeqFloor, maxSeq + 1);
        }
        // 日志只有已被当前快照覆盖的条目：多半是“快照已 rename、旧日志尚未退役”时中断；
        // 若无坏尾且无降级，重跑加载可直接安全退役，不再把旧日志留在磁盘上反复重放。
        journalCoveredOnly = this.#degraded === null && !this.#journalTailUncommitted
          && journalSawEntry && !journalSawUncovered;
      }
    }
    this.#seq = Math.max(maxSeq, tailSeqFloor);

    if (this.#degraded !== null) return;

    // Host 重启：所有未完成轮次标 interrupted（只补一次事件），历史摘要保留。
    for (const session of this.#sessions.values()) {
      for (const round of session.rounds) {
        if (round.state !== 'active') continue;
        round.state = 'interrupted';
        round.closedAt = now;
        round.closeReason = 'host-restart';
        round.disconnectedAt = null;
        appendEvent(round, {
          kind: 'interrupted',
          at: now,
          generation: round.generation,
          detail: 'host-restart',
        });
        session.updatedAt = Math.max(session.updatedAt, now);
        this.#deactivateRound(session, round);
        changed = true;
      }
    }
    // 有可证未提交坏尾时不在此刻改写/清理原件；下次写入前先落盘并验真新快照，再退役旧日志。
    if (changed && !this.#journalTailUncommitted) {
      try {
        this.#writeSnapshotVerified();
        this.#retireCoveredJournal();
      } catch (error) {
        const reason = error instanceof PersistentSessionError && error.details?.cause === 'snapshot-verify-failed'
          ? 'snapshot-verify-failed'
          : 'snapshot-write-failed';
        this.#setDegraded(reason, '迁移/中断标记快照写入或验真失败，已保留原件并禁止写入');
      }
    } else if (!changed && journalCoveredOnly && this.#degraded === null) {
      try {
        this.#retireCoveredJournal();
      } catch {
        // #retireCoveredJournal 已设置降级原因并保留原件；下次重启可重试退役。
      }
    }
  }
}
