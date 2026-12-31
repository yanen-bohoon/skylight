/**
 * item 178 P1/G1：统一 DevSession 模型的冻结契约（RFC §1.3、§2.1、§3.5）。
 *
 * 这一份是七对象（Project / targetDevice / executionHost / DevSession / Channel /
 * Operation / Event）字段、取值词汇、身份分离与唯一性的唯一可执行定义：
 * 类型、schema、守卫、测试都从这里取，不另抄一份。
 *
 * L0：只 import L0（`protocol.js` / `project-scope.js` 不在这里 import，避免环）。
 */

import { DEV_SESSION_MODEL_VERSION } from './protocol.js';

export { DEV_SESSION_MODEL_VERSION };

/** 七对象各自的冻结字段集（RFC §2.1，顺序即契约顺序）。 */
export const PROJECT_FIELDS = Object.freeze(['projectKey', 'sourceFolder', 'createdAt']);

export const TARGET_DEVICE_FIELDS = Object.freeze([
  'targetDeviceId', 'projectKey', 'identityEvidence', 'binding',
]);

export const EXECUTION_HOST_FIELDS = Object.freeze([
  'executionHostId', 'projectKey', 'endpoints',
]);

export const DEV_SESSION_FIELDS = Object.freeze([
  'devSessionId', 'projectKey', 'targetDeviceId', 'executionHostIds', 'goal', 'owner',
  'state', 'createdAt', 'updatedAt', 'closedAt', 'runIds', 'generation',
]);

export const ENDPOINT_FIELDS = Object.freeze([
  'endpointId', 'kind', 'locator', 'generation', 'binding', 'executionHostId', 'targetDeviceId',
]);

export const CHANNEL_FIELDS = Object.freeze([
  'channelId', 'devSessionId', 'role', 'endpoint', 'generation', 'state', 'reachability',
  'capabilities', 'lease',
]);

export const OPERATION_FIELDS = Object.freeze([
  'operationId', 'requestId', 'projectKey', 'devSessionId', 'channelId', 'runId', 'generation',
  'actor', 'authorization', 'impact', 'resources', 'timeoutMs', 'deadlineAt', 'startedAt',
  'finishedAt', 'cancelPolicy', 'phase', 'progress', 'waitingReason', 'result',
]);

export const OPERATION_RESULT_FIELDS = Object.freeze([
  'ok', 'code', 'executed', 'exitCode', 'verification', 'outcome', 'deviceRecovery',
  'evidenceRefs', 'retryable', 'next',
]);

export const EVENT_FIELDS = Object.freeze([
  'seq', 'at', 'clock', 'source', 'projectKey', 'devSessionId', 'targetDeviceId',
  'executionHostId', 'channelId', 'endpointId', 'operationId', 'runId', 'generation',
  'kind', 'validity', 'evidenceRefs',
]);

/** 取值词汇（RFC §2.1 / §2.2 / §2.4 / §3.5）。 */
export const DEV_SESSION_STATES = Object.freeze(['opening', 'active', 'closing', 'closed']);
export const CHANNEL_ROLES = Object.freeze(['serial', 'ssh', 'debug', 'flash', 'observe']);
/** 角色常量映射（代码里按名取，校验仍用上面的冻结数组）。 */
export const CHANNEL_ROLE = Object.freeze({
  SERIAL: 'serial', SSH: 'ssh', DEBUG: 'debug', FLASH: 'flash', OBSERVE: 'observe',
});
export const ENDPOINT_KINDS = Object.freeze(['serial', 'ssh', 'probe', 'flash']);
export const CHANNEL_STATES = Object.freeze([
  'opening', 'open', 'suspended', 'isolated', 'closing', 'closed', 'error',
]);
export const CHANNEL_REACHABILITY = Object.freeze(['online', 'offline', 'ambiguous', 'unknown']);
export const ENDPOINT_BINDING = Object.freeze(['confirmed', 'candidate', 'ambiguous', 'offline']);
export const OPERATION_PHASES = Object.freeze([
  'planned', 'preflight', 'acquiring', 'executing', 'observing', 'releasing',
  'succeeded', 'failed', 'unknown', 'cancelled',
]);
export const EVENT_SOURCES = Object.freeze(['devsession', 'channel', 'operation', 'device', 'evidence']);
export const EVENT_VALIDITY = Object.freeze(['observed', 'unverified', 'ambiguous', 'expired']);
export const EVIDENCE_REF_KINDS = Object.freeze(['log', 'raw']);
export const TARGET_IDENTITY_EVIDENCE = Object.freeze([
  'device-identity', 'board-id', 'probe-serial', 'user-binding',
]);
export const HOST_KEY_VERIFICATION = Object.freeze(['verified', 'dev-auto', 'changed', 'unknown']);
export const IMPACT_KINDS = Object.freeze(['read', 'write', 'control', 'pause', 'reset', 'power']);

/**
 * 事实事件白名单（RFC §2.1 Event.kind）：`TIMELINE_EVENT_KINDS` 11 项。
 * 派生 `boot-cycle` / `deep-sleep` 不进入白名单，只留在报告层。
 */
export const EVENT_KINDS = Object.freeze([
  'online', 'offline', 'migrated', 'boot', 'sleep-enter', 'wake-boot',
  'flash', 'reset', 'ambiguous', 'gap', 'session-closed',
]);

/** 禁止作为新 DevSession 落点的项目键（D9；仅迁移器一次性读取）。 */
export const FORBIDDEN_NEW_PROJECT_KEY = 'uncategorized';

/** 项目键规则与 MCP 入口同一口径：非空、≤512、保留名拒绝；新会话禁止 uncategorized。 */
export function devSessionProjectKeyProblem(value) {
  if (typeof value !== 'string') return 'projectKey must be a non-empty string';
  const trimmed = value.trim();
  if (trimmed.length === 0) return 'projectKey must be a non-empty string';
  if (trimmed.length > 512) return 'projectKey is too long';
  if (trimmed === '__proto__' || trimmed === 'constructor' || trimmed === 'prototype') return 'projectKey is not allowed';
  if (trimmed === FORBIDDEN_NEW_PROJECT_KEY) return 'projectKey uncategorized is only a one-time migration source';
  return null;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const idProblem = (value, label) => {
  if (typeof value !== 'string' || value.length === 0) return `${label} must be a non-empty string`;
  if (!ID_PATTERN.test(value)) return `${label} must be an opaque identifier (no paths or whitespace)`;
  return null;
};

export const devSessionIdProblem = (value) => idProblem(value, 'devSessionId');
export const channelIdProblem = (value) => idProblem(value, 'channelId');
export const operationIdProblem = (value) => idProblem(value, 'operationId');
export const endpointIdProblem = (value) => idProblem(value, 'endpointId');
export const executionHostIdProblem = (value) => idProblem(value, 'executionHostId');
export const runIdProblem = (value) => idProblem(value, 'runId');

/**
 * 定位符形态（COM 号 / PnP 路径 / stableId / host:port / profileId / 设备路径）绝不能
 * 充作 `targetDeviceId`（RFC §1.3、§2.1）。`targetDeviceId` 必须是逻辑设备身份。
 */
const LOCATOR_LIKE_PATTERNS = Object.freeze([
  /^COM\d+$/i,
  /^\/dev\/(?:tty|serial)/i,
  /^(?:\\\\|\\\\.\\|usb[\\/]|pnp:)/i,
  /^(?:USB|VID_|PID_)/i,
  /^[^/\s]+@[^/\s]+:\d+$/, // user@host:port
  /^[^/\s]+:\d+$/, // host:port
  /^profile:/i,
  /^stableId:/i,
  /^serial-log-\d+$/i,
  /^ssh-\d+$/i,
]);

const LOGICAL_PROFILE_PREFIXES = Object.freeze(['esp32s3', 'stm32u5a5', 'arm-cortex-m']);
const U5_TARGET_ID_PATTERN = /^stm32u5a5:([0-9A-Fa-f]{24})$/i;
const ESP32S3_TARGET_ID_PATTERN = /^esp32s3:([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})$/i;
// ARM 通用逻辑身份只接受无冒号的受限序列号，避免 host:port / MAC / 00:11 形态被误当逻辑 ID。
const ARM_TARGET_ID_PATTERN = /^arm-cortex-m:([A-Za-z0-9._-]{1,128})$/i;

/**
 * 已知 profile 前缀的逻辑目标身份规范化：前缀大小写不敏感，先归一前缀再按 profile 规则校验。
 * 返回规范化 deviceId 或 null（非法/定位符形态）。
 */
export function canonicalTargetDeviceId(value) {
  if (value === null || value === undefined) return null;
  if (targetDeviceIdProblem(value) !== null) return null;
  const trimmed = String(value).trim();
  const colon = trimmed.indexOf(':');
  const prefix = colon > 0 ? trimmed.slice(0, colon).toLowerCase() : '';
  if (!LOGICAL_PROFILE_PREFIXES.includes(prefix)) return trimmed;
  const token = trimmed.slice(colon + 1);
  if (prefix === 'stm32u5a5') return `stm32u5a5:${token.toUpperCase()}`;
  if (prefix === 'esp32s3') return `esp32s3:${token.toUpperCase()}`;
  return `arm-cortex-m:${token.toUpperCase()}`;
}

export function targetDeviceIdProblem(value) {
  if (value === null) return null; // 未确认前允许 null（绑定 candidate/ambiguous）
  const base = idProblem(value, 'targetDeviceId');
  if (base !== null) return base;
  const trimmed = value.trim();
  const colon = trimmed.indexOf(':');
  const prefix = colon > 0 ? trimmed.slice(0, colon).toLowerCase() : '';
  if (LOGICAL_PROFILE_PREFIXES.includes(prefix)) {
    // 统一大小写不敏感前缀校验；每个 profile 的 token 规则必须钉死，不能回落到 transport locator 判定。
    if (prefix === 'stm32u5a5') {
      return U5_TARGET_ID_PATTERN.test(trimmed)
        ? null
        : `targetDeviceId must be stm32u5a5:<24-hex UID> (${value})`;
    }
    if (prefix === 'esp32s3') {
      return ESP32S3_TARGET_ID_PATTERN.test(trimmed)
        ? null
        : `targetDeviceId must be esp32s3:<MAC> (${value})`;
    }
    return ARM_TARGET_ID_PATTERN.test(trimmed)
      ? null
      : `targetDeviceId must be arm-cortex-m:<serial-token> (${value})`;
  }
  for (const pattern of LOCATOR_LIKE_PATTERNS) {
    if (pattern.test(value)) return `targetDeviceId must not be a transport locator (${value})`;
  }
  return null;
}

/**
 * SSH 主机与 MCU 目标分离：`executionHostId` 绝不能等于 `targetDeviceId`，
 * 也不能被当成 `targetDeviceId` 使用（RFC §1.3）。
 */
export function identitySeparationProblem({ targetDeviceId = null, executionHostId = null, executionHostIds = null, targetId = null } = {}) {
  const hosts = executionHostIds ?? (executionHostId === null ? [] : [executionHostId]);
  if (targetDeviceId === null || targetDeviceId === undefined) return null;
  for (const host of hosts) {
    if (host === targetDeviceId || host === targetId) {
      return 'executionHostId must not be used as targetDeviceId';
    }
  }
  return null;
}

/** `targetDevice.id` 的绑定是否允许依赖确定身份的控制（RFC §2.1）。 */
export function bindingAllowsControl(binding, identityEvidence = []) {
  if (binding !== 'confirmed') return false;
  if (!Array.isArray(identityEvidence)) return false;
  // probe-serial 单独不能给 confirmed：至少还要 device-identity / board-id / user-binding 之一。
  return identityEvidence.some((item) => item === 'device-identity' || item === 'board-id' || item === 'user-binding');
}

/** 通用的形状校验：必须对象、只含允许字段、必填字段存在。返回问题描述或 null。 */
function shapeProblem(value, fields, required, label, allowExtra = false) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${label} must be an object`;
  for (const key of Object.keys(value)) {
    if (!allowExtra && !fields.includes(key)) return `${label} has unknown field ${key}`;
  }
  for (const key of required) {
    if (!(key in value)) return `${label} is missing ${key}`;
  }
  return null;
}

const oneOf = (value, allowed, label) => (allowed.includes(value) ? null : `${label} must be one of ${allowed.join('/')}`);

export function projectShapeProblem(record) {
  return shapeProblem(record, PROJECT_FIELDS, ['projectKey'], 'Project')
    ?? devSessionProjectKeyProblem(record.projectKey);
}

export function targetDeviceShapeProblem(record) {
  return shapeProblem(record, TARGET_DEVICE_FIELDS, ['targetDeviceId', 'projectKey', 'identityEvidence', 'binding'], 'targetDevice')
    ?? targetDeviceIdProblem(record.targetDeviceId)
    ?? devSessionProjectKeyProblem(record.projectKey)
    ?? (Array.isArray(record.identityEvidence) && record.identityEvidence.every((item) => TARGET_IDENTITY_EVIDENCE.includes(item))
      ? null
      : `targetDevice.identityEvidence must only contain ${TARGET_IDENTITY_EVIDENCE.join('/')}`)
    ?? oneOf(record.binding, ENDPOINT_BINDING, 'targetDevice.binding')
    ?? (record.binding === 'confirmed' && !bindingAllowsControl(record.binding, record.identityEvidence)
      ? 'targetDevice.binding confirmed requires device-identity/board-id/user-binding evidence (probe-serial alone is not enough)'
      : null);
}

export function executionHostShapeProblem(record) {
  return shapeProblem(record, EXECUTION_HOST_FIELDS, ['executionHostId', 'projectKey', 'endpoints'], 'executionHost')
    ?? executionHostIdProblem(record.executionHostId)
    ?? devSessionProjectKeyProblem(record.projectKey)
    ?? (Array.isArray(record.endpoints) && record.endpoints.every((item) => endpointIdProblem(item) === null)
      ? null
      : 'executionHost.endpoints must be endpointId strings');
}

export function endpointShapeProblem(endpoint) {
  return shapeProblem(endpoint, ENDPOINT_FIELDS, ['endpointId', 'kind', 'locator', 'generation', 'binding'], 'Channel.endpoint', true)
    ?? endpointIdProblem(endpoint.endpointId)
    ?? oneOf(endpoint.kind, ENDPOINT_KINDS, 'Channel.endpoint.kind')
    ?? (typeof endpoint.locator === 'string' && endpoint.locator.length > 0 && endpoint.locator.length <= 512
      ? null
      : 'Channel.endpoint.locator must be a non-empty string')
    ?? (Number.isInteger(endpoint.generation) && endpoint.generation >= 0
      ? null
      : 'Channel.endpoint.generation must be a non-negative integer')
    ?? oneOf(endpoint.binding, ENDPOINT_BINDING, 'Channel.endpoint.binding')
    ?? (endpoint.executionHostId === undefined || endpoint.executionHostId === null || executionHostIdProblem(endpoint.executionHostId) === null
      ? null
      : 'Channel.endpoint.executionHostId is invalid')
    ?? (endpoint.targetDeviceId === undefined || endpoint.targetDeviceId === null || targetDeviceIdProblem(endpoint.targetDeviceId) === null
      ? null
      : 'Channel.endpoint.targetDeviceId is invalid');
}

export function devSessionShapeProblem(record) {
  return shapeProblem(record, DEV_SESSION_FIELDS, [
    'devSessionId', 'projectKey', 'targetDeviceId', 'executionHostIds', 'goal', 'owner',
    'state', 'createdAt', 'updatedAt', 'closedAt', 'runIds', 'generation',
  ], 'DevSession')
    ?? devSessionIdProblem(record.devSessionId)
    ?? devSessionProjectKeyProblem(record.projectKey)
    ?? targetDeviceIdProblem(record.targetDeviceId)
    ?? (Array.isArray(record.executionHostIds) && record.executionHostIds.every((item) => executionHostIdProblem(item) === null)
      ? null
      : 'DevSession.executionHostIds must be executionHostId strings')
    ?? identitySeparationProblem({ targetDeviceId: record.targetDeviceId, executionHostIds: record.executionHostIds })
    ?? (typeof record.goal === 'string' ? null : 'DevSession.goal must be a string')
    ?? (record.owner !== null && typeof record.owner === 'object' && !Array.isArray(record.owner)
      && (record.owner.actor === 'human' || record.owner.actor === 'agent')
      ? null
      : 'DevSession.owner must declare actor human|agent')
    ?? oneOf(record.state, DEV_SESSION_STATES, 'DevSession.state')
    ?? (Number.isInteger(record.generation) && record.generation >= 0
      ? null
      : 'DevSession.generation must be a non-negative integer')
    ?? (Array.isArray(record.runIds) ? null : 'DevSession.runIds must be an array');
}

export function channelShapeProblem(record) {
  return shapeProblem(record, CHANNEL_FIELDS, [
    'channelId', 'devSessionId', 'role', 'endpoint', 'generation', 'state', 'reachability',
    'capabilities', 'lease',
  ], 'Channel')
    ?? channelIdProblem(record.channelId)
    ?? devSessionIdProblem(record.devSessionId)
    ?? oneOf(record.role, CHANNEL_ROLES, 'Channel.role')
    ?? endpointShapeProblem(record.endpoint)
    ?? (Number.isInteger(record.generation) && record.generation >= 0
      ? null
      : 'Channel.generation must be a non-negative integer')
    ?? oneOf(record.state, CHANNEL_STATES, 'Channel.state')
    // isolated 只允许 role:'debug'（RFC §2.1 / §2.2）
    ?? (record.state === 'isolated' && record.role !== 'debug' ? "Channel.state isolated is only allowed for role 'debug'" : null)
    ?? oneOf(record.reachability, CHANNEL_REACHABILITY, 'Channel.reachability')
    ?? (Array.isArray(record.capabilities) ? null : 'Channel.capabilities must be an array');
}

export function operationShapeProblem(record) {
  return shapeProblem(record, OPERATION_FIELDS, OPERATION_FIELDS, 'Operation')
    ?? operationIdProblem(record.operationId)
    ?? devSessionProjectKeyProblem(record.projectKey)
    ?? (record.devSessionId === null || devSessionIdProblem(record.devSessionId) === null
      ? null
      : 'Operation.devSessionId is invalid')
    ?? (record.actor === 'human' || record.actor === 'agent' ? null : 'Operation.actor must be human|agent')
    ?? oneOf(record.phase, OPERATION_PHASES, 'Operation.phase')
    ?? (Array.isArray(record.impact) && record.impact.every((item) => IMPACT_KINDS.includes(item))
      ? null
      : `Operation.impact must contain only ${IMPACT_KINDS.join('/')}`)
    ?? (Array.isArray(record.resources) ? null : 'Operation.resources must be an array');
}

export function eventShapeProblem(record) {
  return shapeProblem(record, EVENT_FIELDS, EVENT_FIELDS, 'Event')
    ?? (Number.isInteger(record.seq) && record.seq >= 0 ? null : 'Event.seq must be a non-negative integer')
    ?? (record.clock === 'host' ? null : "Event.clock must be 'host'")
    ?? oneOf(record.source, EVENT_SOURCES, 'Event.source')
    ?? devSessionProjectKeyProblem(record.projectKey)
    ?? devSessionIdProblem(record.devSessionId)
    ?? oneOf(record.kind, EVENT_KINDS, 'Event.kind')
    ?? oneOf(record.validity, EVENT_VALIDITY, 'Event.validity')
    ?? identitySeparationProblem({ targetDeviceId: record.targetDeviceId, executionHostId: record.executionHostId })
    ?? (Array.isArray(record.evidenceRefs)
      ? record.evidenceRefs.map(evidenceRefProblem).find((problem) => problem !== null) ?? null
      : 'Event.evidenceRefs must be an array');
}

/** 宿主绝对路径（RFC §3.5：evidenceRef 永不出现宿主绝对路径）。 */
const ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|mnt|tmp|var|Users|opt)\/)/;

/** 证据引用里永不出现的字段：路径、整屏 ANSI、原始字节/大块内容。 */
const FORBIDDEN_EVIDENCE_KEYS = Object.freeze([
  'path', 'ansi', 'screen', 'bytes', 'rawBytes', 'data', 'chunk', 'content',
]);

/** 空区间的摘要（RFC §3.5 要求 sha256 字段恒为可验证的 64 位 hex 摘要）。 */
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** 纯 JS 128-bit cyrb128 摘要：确定性、零 Node 内置依赖（L0 可运行）。 */
function opaqueDigest(text) {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;
  for (let i = 0; i < text.length; i += 1) {
    const k = text.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  const hex = (n) => (n >>> 0).toString(16).padStart(8, '0');
  return `${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`;
}

/**
 * 不透明归档标识（RFC §3.5）：由 `projectKey + devSessionId + channelId + generation` 派生。
 * 永不包含宿主绝对路径或可读目录名。
 */
export function deriveArchiveId({ projectKey = '', devSessionId = '', channelId = '', generation = 0 } = {}) {
  const canonical = JSON.stringify([
    String(projectKey ?? ''),
    String(devSessionId ?? ''),
    String(channelId ?? ''),
    Number.isInteger(generation) ? generation : 0,
  ]);
  return `arc_${opaqueDigest(canonical)}`;
}

/** 未显式给 channelId 时的确定性通道名：与 SessionRegistry 的 `${devSessionId}:${role}` 同式。 */
export function defaultChannelIdOf(sessionId, source = 'serial') {
  const role = source === 'ssh' ? 'ssh' : source === 'debug' ? 'debug' : 'serial';
  return `${String(sessionId ?? '')}:${role}`;
}

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const ANSI_PATTERN = /\u001b\[/;
const safeOpaqueSegment = (value) => typeof value === 'string'
  && value.length > 0
  && SAFE_SEGMENT_PATTERN.test(value)
  && !value.includes('..')
  && !ABSOLUTE_PATH_PATTERN.test(value);

/** evidenceRef.at：epoch ms 非负整数或可解析 ISO 时间，统一归一化为 epoch ms 整数。 */
export function normalizeEvidenceAt(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function evidenceRefFieldsProblem(ref) {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) return 'evidenceRef must be an object';
  if (!EVIDENCE_REF_KINDS.includes(ref.kind)) {
    return `evidenceRef.kind must be one of ${EVIDENCE_REF_KINDS.join('/')}`;
  }
  const ALLOWED_REF_KEYS = [
    'kind', 'archiveId', 'channelId', 'sessionId', 'source', 'projectKey', 'devSessionId',
    'targetDeviceId', 'executionHostId', 'generation', 'lineCursor', 'offsetBytes',
    'byteOffset', 'length', 'sha256', 'at', 'directoryName',
  ];
  for (const [key, value] of Object.entries(ref)) {
    if (!ALLOWED_REF_KEYS.includes(key)) {
      return `evidenceRef must not carry unknown field ${key}`;
    }
    // projectKey 是身份过滤键（DSH 工作区路径可作项目键），不是文件路径字段；其余字段不许宿主绝对路径。
    if (key !== 'projectKey' && typeof value === 'string' && ABSOLUTE_PATH_PATTERN.test(value)) {
      return `evidenceRef.${key} must not be a host absolute path`;
    }
    if (FORBIDDEN_EVIDENCE_KEYS.includes(key) && value !== undefined) {
      return `evidenceRef must not carry ${key}`;
    }
  }
  const requires = ['archiveId', 'channelId', 'sessionId', 'source'];
  for (const key of requires) {
    if (typeof ref[key] !== 'string' || ref[key].length === 0) {
      return `${ref.kind} evidenceRef requires ${key}`;
    }
  }
  for (const key of ['archiveId', 'channelId', 'sessionId']) {
    if (!safeOpaqueSegment(ref[key])) {
      return `evidenceRef.${key} must be an opaque identifier (no paths or whitespace)`;
    }
  }
  // 身份过滤键（RFC §3.5 / §1.3）：给了就必须是合法不透明标识；devSessionId 与 sessionId
  // 不同则说明跨通道（同 DevSession 下另一通道的日志），两者都必须存在且可核验。
  if (ref.projectKey !== undefined && ref.projectKey !== null) {
    if (typeof ref.projectKey !== 'string' || ref.projectKey.trim() === ''
      || ref.projectKey.trim() === 'uncategorized' || ANSI_PATTERN.test(ref.projectKey)) {
      return 'evidenceRef.projectKey must be a real non-empty project key';
    }
  }
  for (const key of ['devSessionId', 'targetDeviceId', 'executionHostId']) {
    if (ref[key] === undefined || ref[key] === null) continue;
    if (typeof ref[key] !== 'string' || ref[key].trim() === '' || !safeOpaqueSegment(ref[key])) {
      return `evidenceRef.${key} must be an opaque identifier`;
    }
  }
  if (ref.generation !== undefined && (!Number.isInteger(ref.generation) || ref.generation < 0)) {
    return 'evidenceRef.generation must be a non-negative integer';
  }
  if (typeof ref.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(ref.sha256)) {
    return `${ref.kind} evidenceRef requires sha256 (64 hex)`;
  }
  if (normalizeEvidenceAt(ref.at) === null) return `${ref.kind} evidenceRef requires at`;
  if (ref.directoryName !== undefined && !safeOpaqueSegment(ref.directoryName)) {
    return 'evidenceRef.directoryName must be an opaque identifier (no paths or whitespace)';
  }
  if (ref.kind === 'log') {
    if ('byteOffset' in ref || 'rawByteOffset' in ref) return 'log evidenceRef must not carry byteOffset/rawByteOffset';
    if (!Number.isInteger(ref.lineCursor) || ref.lineCursor < 0) return 'log evidenceRef requires lineCursor';
    if (!Number.isInteger(ref.offsetBytes) || ref.offsetBytes < 0) return 'log evidenceRef requires offsetBytes';
    if (!Number.isInteger(ref.length) || ref.length < 0) return 'log evidenceRef requires length';
    return null;
  }
  // kind === 'raw'
  if ('offsetBytes' in ref || 'lineCursor' in ref || 'rawByteOffset' in ref) {
    return 'raw evidenceRef must not carry offsetBytes/lineCursor/rawByteOffset';
  }
  if (!Number.isInteger(ref.byteOffset) || ref.byteOffset < 0) return 'raw evidenceRef requires byteOffset';
  if (!Number.isInteger(ref.length) || ref.length < 0) return 'raw evidenceRef requires length';
  return null;
}

/**
 * 统一 evidenceRef（RFC §3.5）：kind 只有 log/raw，两形共用同一构造与校验。
 * - log：`archiveId/channelId/sessionId/source/lineCursor/offsetBytes/length/sha256/at`
 * - raw：`archiveId/channelId/sessionId/source/byteOffset/length/sha256/at`
 * 禁止宿主绝对路径、整屏 ANSI、原始字节内容与跨 kind 字段（旧双形状已删除）。
 */
export function evidenceRefProblem(ref) {
  return evidenceRefFieldsProblem(ref);
}

/**
 * 唯一构造器：Model / Timeline / Evidence / FlashRecord 共用这一份。
 * 缺省的 archiveId/channelId 由 `projectKey + devSessionId + channelId + generation` 确定性派生，
 * 调用方给的字段与禁止字段一律严格校验（失败抛 Error，不静默改写）。
 */
export function createChannelEvidenceRef(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('evidenceRef input must be an object');
  }
  const kind = input.kind;
  if (!EVIDENCE_REF_KINDS.includes(kind)) {
    throw new TypeError(`evidence kind must be one of ${EVIDENCE_REF_KINDS.join(' / ')}`);
  }
  for (const key of FORBIDDEN_EVIDENCE_KEYS) {
    if (input[key] !== undefined) throw new TypeError(`evidenceRef must not carry ${key}`);
  }
  if (kind === 'log') {
    if (input.byteOffset !== undefined && input.byteOffset !== null) throw new TypeError('log evidence must not carry byteOffset');
    if (input.rawByteOffset !== undefined && input.rawByteOffset !== null) throw new TypeError('log evidence must not carry rawByteOffset');
  } else {
    if (input.offsetBytes !== undefined && input.offsetBytes !== null) throw new TypeError('raw evidence must not carry offsetBytes');
    if (input.lineCursor !== undefined && input.lineCursor !== null) throw new TypeError('raw evidence must not carry lineCursor');
    if (input.rawByteOffset !== undefined && input.rawByteOffset !== null) throw new TypeError('raw evidence must not carry rawByteOffset');
  }
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (!safeOpaqueSegment(sessionId)) {
    throw new TypeError('evidence.sessionId must be an opaque identifier without path separators');
  }
  const source = typeof input.source === 'string' && input.source.trim() !== ''
    ? input.source.trim()
    : 'serial';
  const channelId = typeof input.channelId === 'string' && input.channelId.trim() !== ''
    ? input.channelId.trim()
    : defaultChannelIdOf(sessionId, source);
  if (!safeOpaqueSegment(channelId)) {
    throw new TypeError('evidence.channelId must be an opaque identifier without path separators');
  }
  const projectKey = typeof input.projectKey === 'string' ? input.projectKey : '';
  const generation = Number.isInteger(input.generation) && input.generation >= 0 ? input.generation : 0;
  const archiveId = typeof input.archiveId === 'string' && input.archiveId.trim() !== ''
    ? input.archiveId.trim()
    : deriveArchiveId({ projectKey, devSessionId: sessionId, channelId, generation });
  if (!safeOpaqueSegment(archiveId)) {
    throw new TypeError('evidence.archiveId must be an opaque identifier without path separators');
  }
  let directoryName = null;
  if (input.directoryName !== undefined && input.directoryName !== null) {
    directoryName = typeof input.directoryName === 'string' ? input.directoryName.trim() : '';
    if (!safeOpaqueSegment(directoryName)) {
      throw new TypeError('evidence.directoryName must be an opaque identifier without path separators');
    }
  }
  const atRaw = input.at === undefined || input.at === null ? 0 : input.at;
  const at = normalizeEvidenceAt(atRaw);
  if (at === null) throw new TypeError('evidence.at must be a non-negative epoch ms or ISO timestamp');
  const length = input.length === undefined || input.length === null ? 0 : input.length;
  if (!Number.isInteger(length) || length < 0) throw new TypeError('evidence.length must be a non-negative integer');
  const sha256 = typeof input.sha256 === 'string' && input.sha256 !== '' ? input.sha256 : EMPTY_SHA256;
  if (!SHA256_HEX_PATTERN.test(sha256)) throw new TypeError('evidence.sha256 must be 64 hex characters');
  const devSessionId = typeof input.devSessionId === 'string' && input.devSessionId.trim() !== ''
    ? input.devSessionId.trim()
    : sessionId;
  const identity = {
    ...projectKey !== '' ? { projectKey } : {},
    devSessionId,
    ...typeof input.targetDeviceId === 'string' && input.targetDeviceId !== '' ? { targetDeviceId: input.targetDeviceId } : {},
    ...typeof input.executionHostId === 'string' && input.executionHostId !== '' ? { executionHostId: input.executionHostId } : {},
    ...Number.isInteger(input.generation) && input.generation >= 0 ? { generation } : {},
  };
  const common = {
    kind,
    archiveId,
    channelId,
    sessionId,
    source,
    ...identity,
  };
  let ref;
  if (kind === 'log') {
    const lineCursor = input.lineCursor === undefined || input.lineCursor === null ? 0 : input.lineCursor;
    const offsetBytes = input.offsetBytes === undefined || input.offsetBytes === null ? 0 : input.offsetBytes;
    if (!Number.isInteger(lineCursor) || lineCursor < 0) throw new TypeError('evidence.lineCursor must be a non-negative integer');
    if (!Number.isInteger(offsetBytes) || offsetBytes < 0) throw new TypeError('evidence.offsetBytes must be a non-negative integer');
    ref = {
      ...common,
      lineCursor,
      offsetBytes,
      length,
      sha256,
      at,
      ...directoryName === null ? {} : { directoryName },
    };
  } else {
    const byteOffset = input.byteOffset === undefined || input.byteOffset === null ? 0 : input.byteOffset;
    if (!Number.isInteger(byteOffset) || byteOffset < 0) throw new TypeError('evidence.byteOffset must be a non-negative integer');
    ref = {
      ...common,
      byteOffset,
      length,
      sha256,
      at,
      ...directoryName === null ? {} : { directoryName },
    };
  }
  const problem = evidenceRefFieldsProblem(ref);
  if (problem !== null) throw new TypeError(problem);
  return Object.freeze(ref);
}

/**
 * 归一化一个持久化/传入的 evidenceRef：只接受统一 log/raw 单形状，旧双形状/多余字段一律丢弃（null）。
 * `at` 统一为 epoch ms 整数；身份过滤键（projectKey/devSessionId/...）保留。
 */
export function normalizeEvidenceRef(ref) {
  if (evidenceRefFieldsProblem(ref) !== null) return null;
  const at = normalizeEvidenceAt(ref.at);
  const common = {
    kind: ref.kind,
    archiveId: ref.archiveId,
    channelId: ref.channelId,
    sessionId: ref.sessionId,
    source: ref.source,
    ...ref.projectKey !== undefined ? { projectKey: ref.projectKey } : {},
    ...ref.devSessionId !== undefined ? { devSessionId: ref.devSessionId } : {},
    ...ref.targetDeviceId !== undefined ? { targetDeviceId: ref.targetDeviceId } : {},
    ...ref.executionHostId !== undefined ? { executionHostId: ref.executionHostId } : {},
    ...ref.generation !== undefined ? { generation: ref.generation } : {},
  };
  if (ref.kind === 'log') {
    return Object.freeze({
      ...common,
      lineCursor: ref.lineCursor,
      offsetBytes: ref.offsetBytes,
      length: ref.length,
      sha256: ref.sha256,
      at,
      ...ref.directoryName === undefined ? {} : { directoryName: ref.directoryName },
    });
  }
  return Object.freeze({
    ...common,
    byteOffset: ref.byteOffset,
    length: ref.length,
    sha256: ref.sha256,
    at,
    ...ref.directoryName === undefined ? {} : { directoryName: ref.directoryName },
  });
}

/** generation 隔离（RFC §2.3）：incoming < current 即过期；> current 是协议错误。 */
export function generationVerdict(current, incoming) {
  if (!Number.isInteger(current) || !Number.isInteger(incoming) || incoming < 0 || current < 0) {
    return { ok: false, reason: 'invalid-generation', stale: false };
  }
  if (incoming < current) return { ok: false, reason: 'stale-generation', stale: true };
  if (incoming > current) return { ok: false, reason: 'future-generation', stale: false };
  return { ok: true, reason: null, stale: false };
}

/**
 * 七对象身份与唯一性索引（RFC §1.3、§2.1、U8）。
 *
 * 唯一写入源：只有 `DevSessionRegistry` 调用它；它回答：
 *  - devSessionId / channelId / operationId 全局唯一，跨项目复用一律拒绝；
 *  - targetDeviceId / executionHostId 项目内唯一（跨项目不得复用同一 id）；
 *  - 同一 targetDeviceId 在同一时刻至多一个 active/opening 的 DevSession（U8）；
 *  - 每个 Channel 独立 generation 单调递增，过期拒绝。
 */
export class DevSessionIndex {
  #devSessions = new Map(); // devSessionId -> { projectKey, targetDeviceId, state, generation }
  #channels = new Map(); // channelId -> { devSessionId, projectKey, generation, role }
  #primaryByWorkspace = new Map(); // workspaceDevSessionId -> primary entry id (index-level alias only)
  #operations = new Set(); // operationId
  #targetOwners = new Map(); // targetDeviceId -> projectKey
  #hostOwners = new Map(); // executionHostId -> projectKey
  #activeByTarget = new Map(); // `${projectKey}\u0000${targetDeviceId}` -> devSessionId

  devSession(devSessionId) {
    return this.#devSessions.get(devSessionId) ?? null;
  }

  channel(channelId) {
    return this.#channels.get(channelId) ?? null;
  }

  /** 登记一个 DevSession；返回 `{ ok, problem, code }`。 */
  registerDevSession({
    devSessionId, projectKey, targetDeviceId = null, state = 'opening', generation = 0, executionHostIds = [],
    workspaceDevSessionId = undefined,
  }) {
    const problem = devSessionIdProblem(devSessionId)
      ?? devSessionProjectKeyProblem(projectKey)
      ?? targetDeviceIdProblem(targetDeviceId)
      ?? oneOf(state, DEV_SESSION_STATES, 'DevSession.state')
      ?? (Number.isInteger(generation) && generation >= 0 ? null : 'DevSession.generation must be a non-negative integer')
      ?? identitySeparationProblem({ targetDeviceId, executionHostIds });
    if (problem !== null) return { ok: false, code: 'session/validation-failed', problem };
    const known = this.#devSessions.get(devSessionId);
    if (known !== undefined) {
      return { ok: false, code: 'session/validation-failed', problem: `devSessionId ${devSessionId} already belongs to project ${known.projectKey}` };
    }
    if (targetDeviceId !== null) {
      const owner = this.#targetOwners.get(targetDeviceId);
      if (owner !== undefined && owner !== projectKey) {
        return { ok: false, code: 'session/scope-required', problem: `targetDeviceId ${targetDeviceId} belongs to another project` };
      }
      const activeKey = `${projectKey}\u0000${targetDeviceId}`;
      const live = this.#activeByTarget.get(activeKey);
      if (live !== undefined) {
        const existing = this.#devSessions.get(live);
        const liveOpen = existing !== undefined
          && (existing.state !== 'closed' || this.channelsOfWorkspace(live).length > 0);
        if (liveOpen) {
          return { ok: false, code: 'session/conflict', problem: `targetDeviceId ${targetDeviceId} already has an open DevSession ${live}` };
        }
      }
    }
    for (const hostId of executionHostIds ?? []) {
      const hostProblem = executionHostIdProblem(hostId);
      if (hostProblem !== null) return { ok: false, code: 'session/validation-failed', problem: hostProblem };
      const owner = this.#hostOwners.get(hostId);
      if (owner !== undefined && owner !== projectKey) {
        return { ok: false, code: 'session/scope-required', problem: `executionHostId ${hostId} belongs to another project` };
      }
    }
    this.#devSessions.set(devSessionId, Object.freeze({ projectKey, targetDeviceId, state, generation }));
    if (targetDeviceId !== null) {
      this.#targetOwners.set(targetDeviceId, projectKey);
      if (state === 'opening' || state === 'active') this.#activeByTarget.set(`${projectKey}\u0000${targetDeviceId}`, devSessionId);
    }
    for (const hostId of executionHostIds ?? []) this.#hostOwners.set(hostId, projectKey);
    if (workspaceDevSessionId !== undefined && workspaceDevSessionId !== devSessionId
      && this.#devSessions.has(workspaceDevSessionId)) {
      this.#devSessions.set(devSessionId, Object.freeze({ ...this.#devSessions.get(devSessionId), workspaceDevSessionId }));
      this.#primaryByWorkspace.set(workspaceDevSessionId, devSessionId);
    }
    return { ok: true, code: null, problem: null };
  }

  /**
   * 单卡多通道（RFC §2.1 Channel 多对一 / §1.3）：
   * 主会话行以 entryId 索引，卡片工作区 devSessionId 为同一 DevSession 的逻辑 id。
   * 首个通道建立工作区；后续通道带 `workspaceDevSessionId` 挂到同一工作区下，
   * 各 Channel 独立 generation/状态，关闭某通道只移除该 Channel 而不关闭工作区。
   */
  attachChannel({
    entryId, workspaceDevSessionId, projectKey, role, generation = 0,
    targetDeviceId = null, executionHostId = null, state = 'active',
  }) {
    if (typeof entryId !== 'string' || entryId === '' || typeof workspaceDevSessionId !== 'string' || workspaceDevSessionId === '') {
      return { ok: false, code: 'session/validation-failed', problem: 'entryId and workspaceDevSessionId are required' };
    }
    const existingWorkspace = this.#devSessions.get(workspaceDevSessionId);
    if (existingWorkspace === undefined) {
      if (this.#devSessions.has(entryId)) {
        return { ok: false, code: 'session/validation-failed', problem: `entryId ${entryId} already exists` };
      }
      const created = this.registerDevSession({
        devSessionId: workspaceDevSessionId,
        projectKey,
        targetDeviceId: null, // U8/身份确认在下方显式设置，先不把首通道未确认身份当冲突
        state,
        generation: 0,
        executionHostIds: executionHostId === null ? [] : [executionHostId],
      });
      if (!created.ok) return created;
      return this.#attachAfterWorkspace({
        entryId, workspaceDevSessionId, projectKey, role, generation, targetDeviceId, state,
      }, true);
    }
    if (existingWorkspace.projectKey !== projectKey) {
      return { ok: false, code: 'session/scope-required', problem: `workspace ${workspaceDevSessionId} belongs to another project` };
    }
    if (existingWorkspace.state === 'closed') {
      return { ok: false, code: 'session/closed', problem: `workspace ${workspaceDevSessionId} is closed and cannot revive` };
    }
    if (targetDeviceId !== null && existingWorkspace.targetDeviceId !== null && existingWorkspace.targetDeviceId !== targetDeviceId) {
      return { ok: false, code: 'session/ambiguous', problem: `workspace target ${existingWorkspace.targetDeviceId} conflicts with ${targetDeviceId}` };
    }
    if (executionHostId !== null) {
      const hostProblem = executionHostIdProblem(executionHostId);
      if (hostProblem !== null) return { ok: false, code: 'session/validation-failed', problem: hostProblem };
      const owner = this.#hostOwners.get(executionHostId);
      if (owner !== undefined && owner !== projectKey) {
        return { ok: false, code: 'session/scope-required', problem: `executionHostId ${executionHostId} belongs to another project` };
      }
      this.#hostOwners.set(executionHostId, projectKey);
    }
    return this.#attachAfterWorkspace({
      entryId, workspaceDevSessionId, projectKey, role, generation, targetDeviceId, state,
    }, false);
  }

  #attachAfterWorkspace({ entryId, workspaceDevSessionId, projectKey, role, generation, targetDeviceId, state }, first) {
    if (this.#channels.has(entryId) || this.#devSessions.has(entryId)) {
      return { ok: false, code: 'session/validation-failed', problem: `channel entry ${entryId} already exists` };
    }

    const workspace = this.#devSessions.get(workspaceDevSessionId);
    if (targetDeviceId !== null && workspace.targetDeviceId === null) {
      const targetProblem = targetDeviceIdProblem(targetDeviceId);
      if (targetProblem !== null) return { ok: false, code: 'session/validation-failed', problem: targetProblem };
      const owner = this.#targetOwners.get(targetDeviceId);
      if (owner !== undefined && owner !== projectKey) {
        return { ok: false, code: 'session/scope-required', problem: `targetDeviceId belongs to another project` };
      }
      const activeKey = `${projectKey}\u0000${targetDeviceId}`;
      const live = this.#activeByTarget.get(activeKey);
      if (live !== undefined && live !== workspaceDevSessionId) {
        const liveState = this.#devSessions.get(live)?.state;
        const liveOpen = liveState !== 'closed' || this.channelsOfWorkspace(live).length > 0;
        if (liveOpen) {
          return { ok: false, code: 'session/conflict', problem: `targetDeviceId ${targetDeviceId} already has an open DevSession ${live}` };
        }
      }
      this.#targetOwners.set(targetDeviceId, projectKey);
      this.#activeByTarget.set(activeKey, workspaceDevSessionId);
      this.#devSessions.set(workspaceDevSessionId, Object.freeze({ ...workspace, targetDeviceId }));
    }
    this.#channels.set(entryId, Object.freeze({
      channelId: entryId, devSessionId: workspaceDevSessionId, workspaceDevSessionId, projectKey, generation, role,
    }));
    return { ok: true, code: null, problem: null, channelId: entryId, devSessionId: workspaceDevSessionId };
  }

  channelsOfWorkspace(workspaceDevSessionId) {
    return [...this.#channels.values()]
      .filter((channel) => channel.devSessionId === workspaceDevSessionId)
      .map((channel) => channel.channelId);
  }

  workspaceOfChannel(entryChannelId) {
    return this.#channels.get(entryChannelId)?.devSessionId ?? null;
  }

  /** 关闭一条通道：只标记该 Channel 关闭；仅当工作区下不再有任何通道时工作区才 closed。 */
  closeWorkspaceChannel(entryChannelId) {
    const channel = this.#channels.get(entryChannelId);
    if (channel === undefined) return { ok: true, removed: false, workspaceClosed: false };
    this.#channels.delete(entryChannelId);
    const workspaceDevSessionId = channel.devSessionId;
    const remaining = this.channelsOfWorkspace(workspaceDevSessionId);
    if (remaining.length === 0) {
      const current = this.#devSessions.get(workspaceDevSessionId);
      if (current !== undefined) {
        this.#devSessions.set(workspaceDevSessionId, Object.freeze({ ...current, state: 'closed' }));
        if (current.targetDeviceId !== null) {
          const activeKey = `${current.projectKey}\u0000${current.targetDeviceId}`;
          if (this.#activeByTarget.get(activeKey) === workspaceDevSessionId) this.#activeByTarget.delete(activeKey);
          this.#releaseTargetOwnerIfIdle(current.targetDeviceId);
        }
      }
      return { ok: true, removed: true, workspaceClosed: true };
    }
    return { ok: true, removed: true, workspaceClosed: false };
  }

  /** 更新 DevSession 状态/代次；封闭终态不可复活（RFC §2.3）。 */
  transitionDevSession(devSessionId, { state = undefined, targetDeviceId = undefined, generation = undefined } = {}) {
    const current = this.#devSessions.get(devSessionId);
    if (current === undefined) return { ok: false, code: 'session/not-found', problem: `no DevSession ${devSessionId}` };
    if (current.state === 'closed' && state !== undefined && state !== 'closed') {
      return { ok: false, code: 'session/closed', problem: `DevSession ${devSessionId} is closed and cannot revive` };
    }
    if (state !== undefined) {
      const stateProblem = oneOf(state, DEV_SESSION_STATES, 'DevSession.state');
      if (stateProblem !== null) return { ok: false, code: 'session/validation-failed', problem: stateProblem };
    }
    if (generation !== undefined && (!Number.isInteger(generation) || generation < current.generation)) {
      return { ok: false, code: 'session/validation-failed', problem: 'DevSession.generation must be monotonically increasing' };
    }
    const nextTarget = targetDeviceId === undefined ? current.targetDeviceId : targetDeviceId;
    const targetProblem = targetDeviceIdProblem(nextTarget);
    if (targetProblem !== null) return { ok: false, code: 'session/validation-failed', problem: targetProblem };
    if (nextTarget !== current.targetDeviceId) {
      if (current.state === 'closed') return { ok: false, code: 'session/closed', problem: 'closed DevSession cannot rebind target' };
      // RFC §2.1 身份合并禁令 / G2.4：不同 targetDeviceId 不得自动合并到同一 DevSession；
      // 必须显式标 ambiguous 并由人确认。
      if (current.targetDeviceId !== null && nextTarget !== null) {
        return {
          ok: false,
          code: 'session/ambiguous',
          problem: `targetDeviceId changed from ${current.targetDeviceId} to ${nextTarget}; mark ambiguous and require human confirmation instead of auto-merging`,
        };
      }
      const owner = this.#targetOwners.get(nextTarget);
      if (owner !== undefined && owner !== current.projectKey) {
        return { ok: false, code: 'session/scope-required', problem: `targetDeviceId ${nextTarget} belongs to another project` };
      }
      if (nextTarget !== null) this.#targetOwners.set(nextTarget, current.projectKey);
    }
    const nextState = state === undefined ? current.state : state;
    const nextGeneration = generation === undefined ? current.generation : generation;
    this.#devSessions.set(devSessionId, Object.freeze({
      projectKey: current.projectKey,
      targetDeviceId: nextTarget,
      state: nextState,
      generation: nextGeneration,
    }));
    const activeKey = `${current.projectKey}\u0000${nextTarget}`;
    if (nextTarget !== null) {
      if (nextState === 'opening' || nextState === 'active') this.#activeByTarget.set(activeKey, devSessionId);
      else if (this.#activeByTarget.get(activeKey) === devSessionId) this.#activeByTarget.delete(activeKey);
    }
    if (current.targetDeviceId !== null && current.targetDeviceId !== nextTarget) {
      const oldKey = `${current.projectKey}\u0000${current.targetDeviceId}`;
      if (this.#activeByTarget.get(oldKey) === devSessionId) this.#activeByTarget.delete(oldKey);
      this.#releaseTargetOwnerIfIdle(current.targetDeviceId);
    }
    if (nextTarget !== null && nextState === 'closed') this.#releaseTargetOwnerIfIdle(nextTarget);
    return { ok: true, code: null, problem: null };
  }

  /** 登记一个 Channel：必须归属已存在的 DevSession 且项目一致；channelId 全局唯一。 */
  registerChannel({ channelId, devSessionId, projectKey, role, generation = 0 }) {
    const problem = channelIdProblem(channelId)
      ?? devSessionIdProblem(devSessionId)
      ?? oneOf(role, CHANNEL_ROLES, 'Channel.role')
      ?? (Number.isInteger(generation) && generation >= 0 ? null : 'Channel.generation must be a non-negative integer');
    if (problem !== null) return { ok: false, code: 'session/validation-failed', problem };
    const session = this.#devSessions.get(devSessionId);
    if (session === undefined) return { ok: false, code: 'session/not-found', problem: `no DevSession ${devSessionId}` };
    if (projectKey !== session.projectKey) {
      return { ok: false, code: 'session/scope-required', problem: `Channel ${channelId} projectKey mismatch with DevSession ${devSessionId}` };
    }
    const known = this.#channels.get(channelId);
    if (known !== undefined) {
      return { ok: false, code: 'session/validation-failed', problem: `channelId ${channelId} already belongs to project ${known.projectKey}` };
    }
    this.#channels.set(channelId, Object.freeze({ channelId, devSessionId, workspaceDevSessionId: devSessionId, projectKey, generation, role }));
    return { ok: true, code: null, problem: null };
  }

  /** 每个 Channel 独立 generation：每次重枚举/重连/重绑单调递增，旧代次立即失效。 */
  advanceChannel(channelId, incomingGeneration) {
    const current = this.#channels.get(channelId);
    if (current === undefined) return { ok: false, code: 'session/not-found', problem: `no Channel ${channelId}` };
    if (!Number.isInteger(incomingGeneration) || incomingGeneration <= current.generation) {
      return { ok: false, code: 'session/validation-failed', problem: 'Channel.generation must strictly increase' };
    }
    this.#channels.set(channelId, Object.freeze({ ...current, generation: incomingGeneration }));
    return { ok: true, code: null, problem: null };
  }

  /** 锁内重验：Channel generation 过期或未来一律拒绝写当前投影/时间线/操作结果。 */
  channelGenerationVerdict(channelId, incomingGeneration) {
    const current = this.#channels.get(channelId);
    if (current === undefined) return { ok: false, reason: 'unknown-channel', stale: false };
    return generationVerdict(current.generation, incomingGeneration);
  }

  registerOperation(operationId) {
    const problem = operationIdProblem(operationId);
    if (problem !== null) return { ok: false, code: 'session/validation-failed', problem };
    if (this.#operations.has(operationId)) return { ok: false, code: 'session/conflict', problem: `operationId ${operationId} already exists` };
    this.#operations.add(operationId);
    return { ok: true, code: null, problem: null };
  }

  activeDevSessionForTarget(projectKey, targetDeviceId) {
    return this.#activeByTarget.get(`${projectKey}\u0000${targetDeviceId}`) ?? null;
  }

  /**
   * DOT-007：目标归属只约束当前活跃/打开中的 DevSession，不再永久绑死首个项目。
   * 当目标上不再有任何未关闭会话或打开的通道时释放归属，显式分配给多个项目的
   * 同一设备才能在前一项目关闭后由另一项目使用；同时并发期间仍保留跨项目保护。
   */
  #releaseTargetOwnerIfIdle(targetDeviceId) {
    if (targetDeviceId === null) return;
    for (const [devSessionId, session] of this.#devSessions) {
      if (session.targetDeviceId !== targetDeviceId) continue;
      if (session.state !== 'closed' || this.channelsOfWorkspace(devSessionId).length > 0) return;
    }
    this.#targetOwners.delete(targetDeviceId);
  }

  /** 测试/组合根 teardown 一次性复位；运行期封闭终态仍不可复活。 */
  clear() {
    this.#primaryByWorkspace.clear();
    this.#devSessions.clear();
    this.#channels.clear();
    this.#operations.clear();
    this.#targetOwners.clear();
    this.#hostOwners.clear();
    this.#activeByTarget.clear();
  }

  snapshot() {
    return {
      devSessionIds: [...this.#devSessions.keys()],
      channelIds: [...this.#channels.keys()],
      operationIds: [...this.#operations],
      targetOwners: Object.fromEntries(this.#targetOwners),
      hostOwners: Object.fromEntries(this.#hostOwners),
    };
  }
}
