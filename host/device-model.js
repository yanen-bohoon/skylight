/**
 * 批次 1A：单板观察的最小设备对象模型（Host 内部，先于 MCP）。
 *
 * 上位设计 §3 只要求最小字段，本模块就只实现这些字段，不预支批次 2/3 的调试会话、
 * 计划/令牌、多源时间线：
 *
 * - **Device**：项目内稳定逻辑对象，`{ projectKey, deviceId, alias, identityEvidence }`，
 *   可以离线存在。`identityEvidence` 只收设备身份证据（板卡标识、用户明确绑定、探针
 *   固件里的板卡标识）；**COM 号不是身份**，`createDevice()` 会直接拒绝把 COM 号写成
 *   deviceId 或身份证据。
 * - **Endpoint**：本次可达接口，`{ endpointId, kind, locator, generation, binding }`。
 *   `kind` 只区分 `serial` / `probe`；`generation` 在重新枚举时递增；`binding` 是它和
 *   Device 的绑定状态：`confirmed` / `candidate` / `ambiguous` / `offline`。
 * - **Run**：一次诊断或测试，`{ runId, deviceRefs, startedAt, bootEpoch, outcome,
 *   evidenceRefs }`。证据引用只指向既有日志/raw 游标（`host/log-archive.js` 的
 *   `offsetBytes` / `byteOffset`），不携带任何宿主文件路径。
 *
 * 生命周期（最小版）：
 *
 * ```text
 * Device:   create → (offline | online) → ...           不变的是 deviceId / identityEvidence
 * Endpoint: observe(present) → bind(candidate) → bind(confirmed)
 *           → re-enumerate(generation+1, binding 降级为 candidate) → observe(absent) → offline
 * Run:      create(outcome=running) → complete(succeeded|failed|inconclusive|stopped|unknown)
 * ```
 *
 * 绑定规则是**唯一实现**（`aggregateBinding` / `controlVerdict`）：
 * - 只有「用户明确绑定（与本代 endpoint 对齐）」或「可匹配的设备身份证据」能给
 *   `confirmed`；
 * - USB 复合设备、PnP、会话端口都只是关联线索，最多给 `candidate`；
 * - 端点缺失给 `offline`，多个候选或证据冲突给 `ambiguous`；
 * - 非 `confirmed` 一律拒绝依赖确定身份的控制（`controlVerdict().allowed === false`）。
 *
 * L0：纯数据与纯函数；只 import L0（`project-scope.js`）。
 */

import { resolveProjectKey } from './project-scope.js';
import {
  CHANNEL_REACHABILITY,
  ENDPOINT_BINDING,
  ENDPOINT_KINDS as CONTRACT_ENDPOINT_KINDS,
} from './devsession-contract.js';

/** Endpoint 种类与冻结契约共用同一份（serial/ssh/probe/flash），不再维护第二张枚举。 */
export const ENDPOINT_KINDS = CONTRACT_ENDPOINT_KINDS;

/** 上位 §3 的四种绑定状态（与冻结契约 ENDPOINT_BINDING 同一份）。 */
export const BINDING_STATES = ENDPOINT_BINDING;

/** Endpoint/Channel 可达性词汇（与 Channel.reachability 同一份；独立于 binding/interface presence）。 */
export const ENDPOINT_REACHABILITY = CHANNEL_REACHABILITY;

/**
 * 独立状态轴的轴名（上位 §3）。
 *
 * 六条轴分别报告，不合成一个「设备状态」；前端和 Agent 都读同一份投影，不各自再算。
 */
export const OBSERVATION_AXES = Object.freeze([
  'interface',
  'probe',
  'target',
  'cpu',
  'firmware',
  'occupancy',
]);

/**
 * 每条轴允许的值。
 *
 * - `interface`：接口在线（串口会话 / 探针枚举到的接口）；
 * - `probe`：探针可用；
 * - `target`：目标可达；
 * - `cpu`：CPU 执行态。`halted` 就是「已暂停」；**目标不可达时只能是 `unknown`**；
 * - `firmware`：固件可信度。批次 1 只区分 `verified`（有匹配证据）、`candidate`（只是
 *   候选文件/历史部署）、`unknown`；不做批次 3 的完整匹配；
 * - `occupancy`：操作占用（Host 侧当前是否有操作持有该设备）。
 */
export const AXIS_VALUES = Object.freeze({
  interface: Object.freeze(['online', 'offline', 'unknown']),
  probe: Object.freeze(['available', 'absent', 'unknown']),
  target: Object.freeze(['reachable', 'absent', 'unknown']),
  cpu: Object.freeze(['running', 'halted', 'unknown']),
  firmware: Object.freeze(['verified', 'candidate', 'unknown']),
  occupancy: Object.freeze(['idle', 'busy', 'unknown']),
});

/**
 * 每条轴的默认有效期（毫秒）。
 *
 * 实时轴短、可信度轴长：CPU/目标 5s，探针 10s，接口 30s；固件可信度 60s（它不是
 * 高频量，但也不能拿上次连接的状态冒充当前读数）。读的时候超过有效期一律回落
 * `unknown` + `unavailableReason:'stale'`，同时保留 `lastObservation`。
 */
export const AXIS_TTL_MS = Object.freeze({
  interface: 30_000,
  probe: 10_000,
  target: 5_000,
  cpu: 5_000,
  firmware: 60_000,
  occupancy: 5_000,
});

/** Run 的结果取值（最小集合）。`running` 是创建时的缺省值。 */
export const RUN_OUTCOMES = Object.freeze([
  'running',
  'succeeded',
  'failed',
  'inconclusive',
  'stopped',
  'unknown',
]);

/** 证据引用的种类：只允许既有日志与 raw 游标。 */
export const EVIDENCE_REF_KINDS = Object.freeze(['log', 'raw']);

/**
 * Device.identityEvidence 允许的种类。
 *
 * `probe-serial` 只说明探针身份，单独出现时**不能**给 confirmed（探针能换板）；
 * 真正能给 confirmed 的是 `device-identity` / `board-id`（设备自身返回的标识）以及
 * 与当前 generation 对齐的 `user-binding`（用户明确绑定，见 `bindEndpoint` 的调用方）。
 */
export const IDENTITY_EVIDENCE_KINDS = Object.freeze([
  'device-identity',
  'board-id',
  'probe-serial',
  'user-binding',
]);

/** Endpoint.bindingEvidence 允许的关联线索种类。全部只是线索，不是板卡身份。 */
export const CLUE_KINDS = Object.freeze(['usb-composite', 'pnp', 'session-port', 'device-identity', 'user-binding']);

/**
 * 上位 §6 的语义错误族 → 既有错误码（C8 的批次 1 落点）。
 *
 * 只映射到既有前缀（`device/`、`host/`、`logs/`），不新造族；`SERVICE_ERROR_PREFIXES`
 * 仍是唯一的前缀表。批次 2 若新增码，只在这个表里追加。
 */
export const SEMANTIC_CODES = Object.freeze({
  unsupported: 'device/unsupported',
  target_absent: 'device/target-absent',
  ambiguous: 'device/ambiguous',
  stale: 'device/stale',
  busy: 'device/busy',
  denied: 'host/unauthorized',
  unsafe_read: 'device/unsafe-read',
  outcome_unknown: 'device/outcome-unknown',
  evidence_gap: 'logs/evidence-gap',
});

/** 模型层的领域错误：带既有前缀的码，动作层原样转成失败信封。 */
export class DeviceModelError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DeviceModelError';
    this.code = code;
    if (details !== null && typeof details === 'object' && Object.keys(details).length > 0) {
      this.details = details;
    }
  }
}

const COM_LOCATOR = /^COM(\d+)$/i;
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
const PATH_SEPARATOR = /[\\/]/;
const MAX_IDENTIFIER_LENGTH = 200;
const MAX_ALIAS_LENGTH = 120;
const MAX_LOCATOR_LENGTH = 512;
const MAX_EVIDENCE_VALUE_LENGTH = 512;

/** COM 号形状：它只能当 locator/端口线索，不能当板卡身份。 */
export function isComLocator(value) {
  return typeof value === 'string' && COM_LOCATOR.test(value.trim());
}

function cleanText(value, label, { max = MAX_IDENTIFIER_LENGTH, required = true } = {}) {
  if (typeof value !== 'string') {
    if (!required && (value === undefined || value === null)) return null;
    throw new DeviceModelError('device/invalid', `${label} 必须是非空字符串`);
  }
  const text = value.replace(CONTROL_CHARS, '').trim();
  if (text === '') {
    if (!required) return null;
    throw new DeviceModelError('device/invalid', `${label} 必须是非空字符串`);
  }
  return text.slice(0, max);
}

function optionalText(value, label, max = MAX_IDENTIFIER_LENGTH) {
  if (value === undefined || value === null) return null;
  return cleanText(value, label, { max, required: false });
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new DeviceModelError('device/invalid', `${label} 必须是非负整数`);
  }
  return value;
}

function freezeList(list) {
  return Object.freeze(list.slice());
}

/** 一条设备身份证据。值不能是 COM 号。 */
export function createIdentityEvidence({ kind, value, source = null, observedAt = null } = {}) {
  if (!IDENTITY_EVIDENCE_KINDS.includes(kind)) {
    throw new DeviceModelError(
      'device/invalid',
      `identityEvidence.kind 必须是 ${IDENTITY_EVIDENCE_KINDS.join(' / ')} 之一`,
    );
  }
  if (isComLocator(value)) {
    throw new DeviceModelError('device/invalid', 'COM 号不能作为设备身份证据（只能作为端点 locator/关联线索）');
  }
  return Object.freeze({
    kind,
    value: cleanText(value, 'identityEvidence.value', { max: MAX_EVIDENCE_VALUE_LENGTH }),
    source: optionalText(source, 'identityEvidence.source'),
    observedAt: observedAt === null ? null : assertNonNegativeInteger(observedAt, 'identityEvidence.observedAt'),
  });
}

/**
 * Device：项目内稳定逻辑对象。
 *
 * `deviceId` 由调用方（夹具/未来的设备目录）给；这里只拒绝 COM 号与空串。
 * 设备可以离线存在——`present` 属于 Endpoint，不属于 Device。
 */
export function createDevice({ projectKey, deviceId, alias = null, identityEvidence = [], createdAt = null } = {}) {
  const project = resolveProjectKey(projectKey);
  const id = cleanText(deviceId, 'deviceId');
  if (isComLocator(id)) {
    throw new DeviceModelError('device/invalid', 'deviceId 不能是 COM 号：COM 号只说明端口，不说明板卡');
  }
  if (!Array.isArray(identityEvidence)) {
    throw new DeviceModelError('device/invalid', 'identityEvidence 必须是数组');
  }
  return Object.freeze({
    projectKey: project,
    deviceId: id,
    alias: optionalText(alias, 'alias', MAX_ALIAS_LENGTH),
    identityEvidence: freezeList(identityEvidence.map((item) => createIdentityEvidence(item))),
    createdAt: createdAt === null ? null : assertNonNegativeInteger(createdAt, 'createdAt'),
  });
}

/** 一条关联线索。USB 复合设备 / PnP / 会话端口都只是线索。 */
export function createBindingClue({ kind, value, source = null, observedAt = null } = {}) {
  if (!CLUE_KINDS.includes(kind)) {
    throw new DeviceModelError('device/invalid', `bindingEvidence.kind 必须是 ${CLUE_KINDS.join(' / ')} 之一`);
  }
  return Object.freeze({
    kind,
    value: cleanText(value, 'bindingEvidence.value', { max: MAX_EVIDENCE_VALUE_LENGTH }),
    source: optionalText(source, 'bindingEvidence.source'),
    observedAt: observedAt === null ? null : assertNonNegativeInteger(observedAt, 'bindingEvidence.observedAt'),
  });
}

/**
 * Endpoint：本次可达接口。
 *
 * `binding` 是**到 Device 的绑定**，不是接口在线状态；接口在线另行由状态轴
 * `interface` 报告。`binding:'offline'` 表示端点当前不可达（重新枚举后要先复核）。
 */
export function createEndpoint({
  projectKey,
  endpointId,
  kind,
  locator,
  generation = 1,
  binding = 'ambiguous',
  deviceId = null,
  bindingEvidence = [],
  present = true,
  reachability = undefined,
  observedAt = null,
  source = null,
} = {}) {
  const project = resolveProjectKey(projectKey);
  const id = cleanText(endpointId, 'endpointId');
  if (!ENDPOINT_KINDS.includes(kind)) {
    throw new DeviceModelError('device/invalid', `endpoint.kind 必须是 ${ENDPOINT_KINDS.join(' / ')} 之一`);
  }
  if (!BINDING_STATES.includes(binding)) {
    throw new DeviceModelError('device/invalid', `endpoint.binding 必须是 ${BINDING_STATES.join(' / ')} 之一`);
  }
  if (binding === 'confirmed' && (deviceId === null || deviceId === undefined)) {
    throw new DeviceModelError('device/invalid', 'confirmed 绑定必须给出 deviceId');
  }
  // Endpoint.binding、Channel.reachability 与接口 presence(present) 三轴分离：
  // offline 绑定不再隐含 present=false；调用方显式给三轴，缺省 reachability 才由 present 派生。
  const resolvedReachability = reachability === undefined
    ? (present === true ? 'online' : 'offline')
    : reachability;
  if (!ENDPOINT_REACHABILITY.includes(resolvedReachability)) {
    throw new DeviceModelError('device/invalid', `endpoint.reachability 必须是 ${ENDPOINT_REACHABILITY.join(' / ')} 之一`);
  }
  if (!Array.isArray(bindingEvidence)) {
    throw new DeviceModelError('device/invalid', 'bindingEvidence 必须是数组');
  }
  return Object.freeze({
    projectKey: project,
    endpointId: id,
    kind,
    locator: cleanText(locator, 'locator', { max: MAX_LOCATOR_LENGTH }),
    generation: assertNonNegativeInteger(generation, 'generation'),
    binding,
    deviceId: deviceId === null || deviceId === undefined ? null : cleanText(deviceId, 'deviceId'),
    bindingEvidence: freezeList(bindingEvidence.map((item) => createBindingClue(item))),
    present: present === true,
    reachability: resolvedReachability,
    observedAt: observedAt === null ? null : assertNonNegativeInteger(observedAt, 'observedAt'),
    source: optionalText(source, 'source'),
  });
}

/**
 * 证据引用：只指向既有日志/raw 游标。
 *
 * - `log`：`{ kind:'log', sessionId, offsetBytes, directoryName? }`，来自 `logs.read`
 *   的 `nextOffsetBytes`；
 * - `raw`：`{ kind:'raw', sessionId, byteOffset }`，来自 `serial.raw.read` 的
 *   `nextOffset`（raw.bin 文件偏移）。
 *
 * 不接受路径字段；`sessionId` 的安全字符集由 `host/device-service.js` 用归档层自己的
 * `isSafeLogSegment` 再验一次（本模块是 L0，不能 import 归档层）。
 */
export function createEvidenceRef({ kind, sessionId, offsetBytes, byteOffset, directoryName = null, at = null } = {}) {
  if (!EVIDENCE_REF_KINDS.includes(kind)) {
    throw new DeviceModelError('device/evidence-invalid', `evidence.kind 必须是 ${EVIDENCE_REF_KINDS.join(' / ')} 之一`);
  }
  const id = cleanText(sessionId, 'evidence.sessionId');
  if (PATH_SEPARATOR.test(id)) {
    throw new DeviceModelError('device/evidence-invalid', 'evidence.sessionId 不能包含路径分隔符');
  }
  let directory = null;
  if (directoryName !== null && directoryName !== undefined) {
    directory = cleanText(directoryName, 'evidence.directoryName');
    if (PATH_SEPARATOR.test(directory)) {
      throw new DeviceModelError('device/evidence-invalid', 'evidence.directoryName 不能包含路径分隔符');
    }
  }
  if (kind === 'log') {
    if (byteOffset !== undefined && byteOffset !== null) {
      throw new DeviceModelError('device/evidence-invalid', 'log 证据不接受 byteOffset');
    }
    const offset = offsetBytes === undefined || offsetBytes === null ? 0 : offsetBytes;
    return Object.freeze({
      kind,
      sessionId: id,
      offsetBytes: assertNonNegativeInteger(offset, 'evidence.offsetBytes'),
      ...directory === null ? {} : { directoryName: directory },
      ...at === null ? {} : { at: assertNonNegativeInteger(at, 'evidence.at') },
    });
  }
  if (offsetBytes !== undefined && offsetBytes !== null) {
    throw new DeviceModelError('device/evidence-invalid', 'raw 证据不接受 offsetBytes');
  }
  const offset = byteOffset === undefined || byteOffset === null ? 0 : byteOffset;
  return Object.freeze({
    kind,
    sessionId: id,
    byteOffset: assertNonNegativeInteger(offset, 'evidence.byteOffset'),
    ...at === null ? {} : { at: assertNonNegativeInteger(at, 'evidence.at') },
  });
}

/**
 * Run：一次诊断或测试，可跨多条会话。
 *
 * `bootEpoch` 由调用方给（目标重启一次加一）；批次 1 只记录，不推断。`outcome`
 * 创建时恒为 `running`，由 `completeRun` 收尾；不允许创建即成功（不伪造结果）。
 */
export function createRun({
  runId,
  projectKey,
  deviceRefs,
  startedAt,
  bootEpoch = 0,
  outcome = 'running',
  evidenceRefs = [],
  sessionId = null,
  endedAt = null,
} = {}) {
  const project = resolveProjectKey(projectKey);
  const id = cleanText(runId, 'runId');
  if (!Array.isArray(deviceRefs) || deviceRefs.length === 0) {
    throw new DeviceModelError('device/invalid', 'Run 至少需要一个 deviceRef');
  }
  const refs = deviceRefs.map((value) => cleanText(value, 'deviceRef'));
  if (new Set(refs).size !== refs.length) {
    throw new DeviceModelError('device/invalid', 'deviceRefs 不能重复');
  }
  if (!RUN_OUTCOMES.includes(outcome)) {
    throw new DeviceModelError('device/invalid', `outcome 必须是 ${RUN_OUTCOMES.join(' / ')} 之一`);
  }
  if (!Array.isArray(evidenceRefs)) {
    throw new DeviceModelError('device/evidence-invalid', 'evidenceRefs 必须是数组');
  }
  return Object.freeze({
    runId: id,
    projectKey: project,
    deviceRefs: freezeList(refs),
    startedAt: assertNonNegativeInteger(startedAt, 'startedAt'),
    bootEpoch: assertNonNegativeInteger(bootEpoch, 'bootEpoch'),
    outcome,
    evidenceRefs: freezeList(evidenceRefs.map((ref) => createEvidenceRef(ref))),
    sessionId: optionalText(sessionId, 'sessionId'),
    endedAt: endedAt === null ? null : assertNonNegativeInteger(endedAt, 'endedAt'),
  });
}

/**
 * 由一组端点聚合出设备级绑定状态（最弱的一环说了算）。
 *
 * 没有任何端点时**不能**说 confirmed：一个设备没有可达接口，身份无从复核。
 */
export function aggregateBinding(endpoints) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) return 'ambiguous';
  if (endpoints.some((endpoint) => endpoint.binding === 'offline')) return 'offline';
  if (endpoints.some((endpoint) => endpoint.binding === 'ambiguous')) return 'ambiguous';
  if (endpoints.every((endpoint) => endpoint.binding === 'confirmed')) return 'confirmed';
  return 'candidate';
}

/**
 * 绑定状态 → 能否做「依赖确定身份的控制」。
 *
 * 只读/候选/历史浏览不受限制；控制必须在 confirmed 上。返回的码都在既有 `device/` 族。
 */
export function controlVerdict(binding) {
  if (binding === 'confirmed') return Object.freeze({ allowed: true, code: null, reason: null });
  if (binding === 'offline') {
    return Object.freeze({ allowed: false, code: SEMANTIC_CODES.target_absent, reason: 'binding-offline' });
  }
  if (binding === 'candidate') {
    return Object.freeze({ allowed: false, code: SEMANTIC_CODES.ambiguous, reason: 'binding-only-candidate' });
  }
  return Object.freeze({ allowed: false, code: SEMANTIC_CODES.ambiguous, reason: 'binding-ambiguous' });
}

/**
 * 线索里所有不同的 `device-identity` 值（USB/PnP/会话端口都不算）。
 *
 * 多个不同值 = 证据冲突（N2），调用方必须判 `ambiguous`，不能取第一条。
 */
export function durableIdentityValuesOf(clues) {
  if (!Array.isArray(clues)) return [];
  const values = [];
  for (const clue of clues) {
    if (clue?.kind !== 'device-identity') continue;
    if (!values.includes(clue.value)) values.push(clue.value);
  }
  return values;
}

/**
 * 线索里唯一可用于 confirmed 的设备身份证据值；没有或存在冲突（多个不同值）时返回 `null`。
 */
export function durableIdentityValueOf(clues) {
  const values = durableIdentityValuesOf(clues);
  return values.length === 1 ? values[0] : null;
}

/** 一组线索里真正能用于关联的（非身份）线索值。 */
export function correlationValuesOf(clues) {
  if (!Array.isArray(clues)) return [];
  return clues
    .filter((clue) => clue?.kind === 'usb-composite' || clue?.kind === 'pnp' || clue?.kind === 'session-port')
    .map((clue) => `${clue.kind}:${clue.value}`);
}

/**
 * 语义名 → 既有码。未知语义名是程序员错误。
 * @param {keyof typeof SEMANTIC_CODES} name
 */
export function semanticCodeOf(name) {
  const code = SEMANTIC_CODES[name];
  if (typeof code !== 'string') throw new TypeError(`unknown semantic code ${String(name)}`);
  return code;
}
