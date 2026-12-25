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

export function targetDeviceIdProblem(value) {
  if (value === null) return null; // 未确认前允许 null（绑定 candidate/ambiguous）
  const base = idProblem(value, 'targetDeviceId');
  if (base !== null) return base;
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

/**
 * 统一 evidenceRef（RFC §3.5）：kind 只有 log/raw。
 * log 用 lineCursor/offsetBytes；raw 用 byteOffset（原 rawByteOffset 统一为此名）。
 * 禁止宿主绝对路径、整屏 ANSI、原始字节内容与跨 kind 字段。
 */
export function evidenceRefProblem(ref) {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) return 'evidenceRef must be an object';
  if (!EVIDENCE_REF_KINDS.includes(ref.kind)) {
    return `evidenceRef.kind must be one of ${EVIDENCE_REF_KINDS.join('/')}`;
  }
  for (const [key, value] of Object.entries(ref)) {
    if (typeof value === 'string' && ABSOLUTE_PATH_PATTERN.test(value)) {
      return `evidenceRef.${key} must not be a host absolute path`;
    }
  }
  if (ref.kind === 'log') {
    if ('byteOffset' in ref || 'rawByteOffset' in ref) return 'log evidenceRef must not carry byteOffset/rawByteOffset';
    for (const key of ['archiveId', 'channelId', 'sessionId', 'source']) {
      if (typeof ref[key] !== 'string' || ref[key].length === 0) {
        return `log evidenceRef requires ${key}`;
      }
    }
    if (!Number.isInteger(ref.lineCursor) || ref.lineCursor < 0) return 'log evidenceRef requires lineCursor';
    return null;
  }
  // kind === 'raw'
  if ('offsetBytes' in ref || 'lineCursor' in ref) return 'raw evidenceRef must not carry offsetBytes/lineCursor';
  for (const key of ['archiveId', 'channelId', 'sessionId', 'source']) {
    if (typeof ref[key] !== 'string' || ref[key].length === 0) {
      return `raw evidenceRef requires ${key}`;
    }
  }
  if (!Number.isInteger(ref.byteOffset) || ref.byteOffset < 0) return 'raw evidenceRef requires byteOffset';
  return null;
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
  registerDevSession({ devSessionId, projectKey, targetDeviceId = null, state = 'opening', generation = 0, executionHostIds = [] }) {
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
      if (live !== undefined && (state === 'opening' || state === 'active')) {
        const existing = this.#devSessions.get(live);
        if (existing !== undefined && (existing.state === 'opening' || existing.state === 'active')) {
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
    return { ok: true, code: null, problem: null };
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
      if ('targetDeviceId' in current) this.#targetOwners.delete(current.targetDeviceId);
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
    }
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
    this.#channels.set(channelId, Object.freeze({ devSessionId, projectKey, generation, role }));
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

  /** 测试/组合根 teardown 一次性复位；运行期封闭终态仍不可复活。 */
  clear() {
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
