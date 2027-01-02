/**
 * Debug 五工具的共享执行路径与第一阶段实现（L3）。
 *
 * 这一层只做 v2.0 §2 的“Host 负责时序、权限、资源、恢复和证据”：
 * - 五个动作进入同一个服务、同一把会话/探针锁；一条会话同时只有一条底层控制命令
 *   （复用 `DebugSession` 的单在途/取消/关闭状态机）。
 * - `debug_session`：系统枚举、显式打开、缓存/刷新状态、四维能力、逐项关闭。
 * - `debug_control.capture`：把 v2.0 §4.2 的序列交给 OpenOCD 适配器在一条本地操作内
 *   执行（预检→记录原状态→按条件 halt→预算内采集→只恢复本次暂停的核→读回核实），
 *   服务层只生成不可变 `snapshotId` 并保存逐核 before/after/缺失/暂停时长/恢复结果。
 * - `debug_inspect.read`：只从同一 capture 的 snapshot 解析；缺项 `not_captured`，
 *   过期 `expired`，绝不访问当前硬件补读。`sessionId+generation` 才走实时读，且只对
 *   已确认停止的核执行，绝不隐式 pause/reset/连接。
 * - `debug_trace`：真实串口事件源的有界环形缓冲与独立游标；没有真实来源就明确拒绝，
 *   不拿 Host 日志冒充硬件跟踪。
 * - `debug_experiment`：计划规范化/指纹/有效期/授权校验与样本有效性计算；真实运行
 *   在本单元明确 `unsupported`，不产生假数据。
 *
 * 默认关闭：只有共用调试门的三道条件同时满足才会构造适配器；关闭时本服务只是一个不建
 * 进程/计时器/监听的普通对象，五个工具仍出现在 tools/list 里，可查能力与枚举。
 * v1.3 起旧 D1/D4 壳入口已删除，本服务是唯一真实调试执行入口。
 *
 * L3：只 import L0–L3；不碰 DOM、不新增第二条日志/轮询。
 */

import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createDebugSession } from './debug-session.js';
import { debugOpenOcdGateProblem } from './debug-gate.js';
import {
  DEBUG_OPENOCD_FAULT_SNAPSHOT_NOTE,
  DEBUG_OPENOCD_SOURCE,
  openOcdScriptsDirFor,
  resolveOpenOcdFaultSnapshotCapability,
} from './debug-openocd-adapter.js';
import { createOpenOcdDebugBackendAdapter } from './debug-backend-adapter.js';
import {
  CMSIS_DAP_V2_PROBE_PROFILE,
  ESP32S3_PROBE_PROFILE,
  MAC_PATTERN,
  createProbeRegistry,
  discoveryProbeDescriptorOf,
  probeTargetCompatibilityProblem,
} from './probe-registry.js';
import { createCmsisDapV2Provider, enumerateCmsisDapV2Probes } from './probe-cmsis-dap-v2.js';
import {
  WINDOWS_CMSIS_DAP_QUERY_TIMEOUT_DEFAULT_MS,
  createDefaultCmsisDapV2Provider,
} from './cmsis-dap-winusb-reader.js';
import {
  TARGET_PROFILE_ESP32S3,
  TARGET_PROFILE_STM32U5A5,
  createDefaultTargetProfileRegistry,
  parseTargetDeviceRef,
  resolveStm32U5AccessPolicyAliases,
  validateStm32U5A5AccessPolicy,
} from './target-profile-registry.js';
import { assignTraceEventSeq, traceSourceLostStateOf } from './trace-event-source-contract.js';
import {
  DEBUG_LIMITS,
  DEBUG_RESOURCE_ADMISSION,
  DEBUG_ACTIONS,
  DEBUG_CONTROL_ACTIONS,
  DEBUG_CONTROL_ESTIMATED_DURATION_MS,
  DEBUG_FIVE_TOOL_ACTIONS,
  DEBUG_GATE_REQUIREMENTS,
  DEBUG_PROBE_ENUMERATION_STATES,
  DEBUG_TOOL_ACTIONS,
  canonicalJson,
  debugControlActionProblem,
  debugControlValue,
  debugFiveToolActionProblem,
  debugError as rawDebugError,
  debugOk as rawDebugOk,
  memoryRangeProblem,
} from './debug-tools-contract.js';

function debugEnvelopeError(code, message, options) {
  return debugEnvelopeAxes(rawDebugError(code, message, options));
}
function debugEnvelopeOk(value, extra) {
  const body = rawDebugOk(value, extra);
  // 顶层显式 outcome 由业务点给定（若业务已算）则保留；否则按 debugOk 推 succeeded。
  return { ...body, executed: true, outcome: 'succeeded', verification: body.verification ?? 'skipped' };
}

import { intervalsFromEvents, summarizeExperiment } from './debug-experiment-math.js';
import { createSerialEventSource, serialTraceEventOf } from './debug-event-source.js';
import { evaluateGrant, isCleanupGrant } from './debug-grants.js';
import { authorizeHostAction } from './actions.js';
import { loadElfFile } from './debug-elf.js';
import {
  compareDebugElfWithFirmware,
  debugFlashOutcomeSummary,
  debugLaunchAttachWarnings,
  normalizeDebugLaunchAttachRequest,
  normalizeFirmwareIdentity,
  normalizePlannedFirmware,
} from './debug-launch-attach-contract.js';
import { flashChipKey } from './flash-backend-contract.js';
import { PersistentSessionError, persistentDebugIdentity } from './persistent-session-store.js';
import {
  WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE,
  WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS,
  parseUsbInstanceId,
  queryWindowsPnp,
  resolveWindowsPnpQueryTimeoutMs,
  resolveWindowsProbePlan,
} from './debug-probe-pnp.js';
import { CHANNEL_ROLE } from './session-registry.js';
import { entryVisible, requireScope } from './project-scope.js';
import {
  PhysicalPortLock,
  PHYSICAL_PORT_BUSY_REASON,
  canonicalPortPath,
  physicalPortResourceKeys,
} from './physical-port-lock.js';
import { createDeviceClaimStore } from './device-claim-store.js';
import { observeClientRevocations } from './client-registry.js';
import { canonicalTargetDeviceId } from './devsession-contract.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

const LAUNCH_FLASH_EXECUTION_PHASES = new Set([
  'pre-submit',
  'open-only',
  'committed',
  'phase-unknown',
]);

const TARGET_PROFILE_REGISTRY = createDefaultTargetProfileRegistry();
const DEFAULT_TARGET_PROFILE = TARGET_PROFILE_REGISTRY.get(TARGET_PROFILE_ESP32S3);
const PROBE_PROFILE = ESP32S3_PROBE_PROFILE;

/**
 * 按请求 profileRef 解析目标 profile；未指定时保持 ESP32-S3 默认，不再全局钉死适配器目标。
 * 显式给出未知 profileRef 时必须 fail-closed 返回 null，绝不静默回退到 ESP32-S3。
 */
function targetProfileOfParams(params = {}) {
  const ref = textOf(params.profileRef);
  if (ref === null) return DEFAULT_TARGET_PROFILE;
  const resolved = TARGET_PROFILE_REGISTRY.resolve(ref);
  return resolved.ok === true ? resolved.profile : null;
}

function unsupportedProfileFailure(ref) {
  return debugEnvelopeError('unsupported', `不支持的调试配置 ${typeof ref === 'string' && ref.trim() !== '' ? ref.trim() : '<missing>'}`, {
    stage: 'preflight',
    executed: false,
    next: 'set profileRef:"esp32s3" or "stm32u5a5" (supported profiles)',
    details: {
      reason: 'profile-unsupported',
      argument: 'profileRef',
      allowed: [...DEBUG_GATE_REQUIREMENTS.refs.profileRef.enum],
    },
  });
}

function probeProfileForTargetProfile(targetProfile) {
  return targetProfile?.profileRef === TARGET_PROFILE_STM32U5A5
    ? CMSIS_DAP_V2_PROBE_PROFILE
    : ESP32S3_PROBE_PROFILE;
}

function targetProfileOfRecord(record) {
  const ref = textOf(record?.targetProfileRef);
  if (ref !== null) {
    // 显式但未知的 targetProfileRef 必须 fail-closed，绝不回落 ESP32 默认。
    return TARGET_PROFILE_REGISTRY.get(ref) ?? null;
  }
  // 仅缺失 targetProfileRef 的历史记录保留 ESP32 兼容默认。
  return DEFAULT_TARGET_PROFILE;
}

function targetProfileFailureOfRecord(record) {
  if (targetProfileOfRecord(record) !== null) return null;
  return debugEnvelopeError('unsupported', `记录引用了未知目标配置 ${String(record?.targetProfileRef ?? '')}`, {
    stage: 'preflight',
    executed: false,
    details: { reason: 'profile-unsupported', targetProfileRef: record?.targetProfileRef ?? null },
  });
}

/**
 * fault 快照能力（固定版本矩阵，纯查询，不触碰硬件）：
 * 通用 `reg <name>` 只证明软件接口，不把假进程测试表述为真实 OpenOCD 完整故障诊断。
 */
function faultSnapshotCapabilityForProfile(profile, toolVersion = null) {
  const version = typeof toolVersion === 'string' && toolVersion.trim() !== '' ? toolVersion.trim() : null;
  if (profile === null || profile === undefined) {
    return {
      status: 'unsupported',
      profile: null,
      targetChip: null,
      targetProfileRef: null,
      transport: 'generic-reg',
      registers: [],
      versions: {},
      version,
      verification: 'none',
      reason: 'profile-unsupported',
      note: DEBUG_OPENOCD_FAULT_SNAPSHOT_NOTE,
    };
  }
  const backend = isPlainObject(profile.debugBackend) ? profile.debugBackend : {};
  const resolved = resolveOpenOcdFaultSnapshotCapability({
    profile: backend.profile ?? null,
    targetChip: backend.targetChip ?? profile.profileRef,
    targetProfileRef: profile.profileRef,
    toolVersion: version,
  });
  return {
    ...resolved,
    registers: [...resolved.registers],
    versions: { ...resolved.versions },
  };
}

/**
 * 把 fault 寄存器读取结果整理成结构化诊断：
 * - 全部读到：status=ok，但 capability 仍如实标注未在真实 OpenOCD/硬件验证；
 * - 部分读到/缺寄存器：status=partial/not_captured，附 missing 与逐项 diagnostics，
 *   不冒充完整故障快照。
 */
function faultSnapshotDiagnostic({
  names = [],
  registers = {},
  missingEntries = [],
  capability = null,
} = {}) {
  const values = {};
  const missing = [];
  for (const name of names) {
    if (isPlainObject(registers) && Object.hasOwn(registers, name)) values[name] = registers[name];
    else missing.push(name);
  }
  const byName = new Map();
  if (Array.isArray(missingEntries)) {
    for (const entry of missingEntries) {
      if (entry?.kind !== 'register' || typeof entry.name !== 'string' || byName.has(entry.name)) continue;
      byName.set(entry.name, entry);
    }
  }
  const diagnostics = missing.map((name) => {
    const entry = byName.get(name);
    const reason = typeof entry?.reason === 'string' && entry.reason !== '' ? entry.reason : 'not_read';
    return {
      register: name,
      reason,
      ...(typeof entry?.detail === 'string' && entry.detail !== '' ? { detail: entry.detail } : {}),
    };
  });
  const captured = Object.keys(values).length;
  const status = missing.length === 0 ? 'ok' : (captured > 0 ? 'partial' : 'not_captured');
  return {
    kind: 'fault',
    status,
    values,
    expected: [...names],
    missing,
    diagnostics,
    allRequestedRegistersRead: missing.length === 0,
    ...(capability === null ? {} : { capability }),
  };
}

function inspectItemsSummary(items) {
  return {
    requested: items.length,
    ok: items.filter((item) => item.status === 'ok').length,
    partial: items.filter((item) => item.status === 'partial').length,
    notCaptured: items.filter((item) => item.status === 'not_captured').length,
    failed: items.filter((item) => !['ok', 'partial', 'not_captured'].includes(item.status)).length,
  };
}

/**
 * 从 flash 能力返回值/异常中提取真实执行证据（item 257 同口径的 executionPhase/
 * executed/submitted/cleanup），不凭异常本身就是“未执行”。
 */
function flashThrownEvidenceOf(error) {
  const evidence = {};
  const copy = (source) => {
    if (!isPlainObject(source)) return;
    for (const key of [
      'ok', 'error', 'executed', 'submitted', 'outcome', 'verification', 'device',
      'exitCode', 'processesStarted', 'executionPhase', 'cleanup', 'flashId',
      'fingerprint', 'backend', 'transport', 'action', 'deviceId', 'probeSerial',
      'retry',
    ]) {
      if (source[key] !== undefined) evidence[key] = source[key];
    }
  };
  copy(error?.result);
  copy(error?.flashResult);
  copy(error?.evidence);
  copy(error?.cause);
  if (isPlainObject(error?.details)) copy(error.details);
  copy(error);
  return Object.keys(evidence).length === 0 ? null : evidence;
}

function launchFlashExecutionPhaseOf(result) {
  if (!isPlainObject(result)) return null;
  const explicit = textOf(result.executionPhase)
    ?? textOf(result.error?.details?.executionPhase);
  if (explicit !== null && LAUNCH_FLASH_EXECUTION_PHASES.has(explicit)) return explicit;
  const submitted = typeof result.submitted === 'boolean' ? result.submitted : null;
  if (result.executed === true || submitted === true) return 'committed';
  const started = Number.isInteger(result.processesStarted) ? result.processesStarted : 0;
  if (result.executed === false && started > 0) return 'open-only';
  if (result.executed === false && submitted !== true) return 'pre-submit';
  if (result.outcome === 'not-executed') return 'pre-submit';
  return null;
}

/**
 * 归一化 launch 烧录层的执行证据：只有明确提交前（pre-submit/open-only）证据才保留
 * 未执行；committed/phase-unknown 或证据缺失一律保守视为可能已写入，结局未知且禁止自动重试。
 */
function normalizeLaunchFlashEvidence(result) {
  const evidence = isPlainObject(result) ? { ...result } : {};
  let phase = launchFlashExecutionPhaseOf(evidence);
  if (phase === null) phase = 'phase-unknown';
  const submitted = typeof evidence.submitted === 'boolean' ? evidence.submitted : null;
  let executed = evidence.executed === true || submitted === true
    || phase === 'committed' || phase === 'phase-unknown';
  let outcome = typeof evidence.outcome === 'string' && evidence.outcome !== '' ? evidence.outcome : null;
  let verification = typeof evidence.verification === 'string'
    ? evidence.verification
    : (executed ? 'unknown' : 'skipped');
  const device = typeof evidence.device === 'string' && evidence.device !== ''
    ? evidence.device
    : 'unverified';
  if (phase === 'phase-unknown') {
    executed = true;
    outcome = 'unknown';
    if (verification === 'skipped') verification = 'unknown';
  } else if (phase === 'committed') {
    if (outcome === null || outcome === 'not-executed') outcome = 'unknown';
  } else if (phase === 'pre-submit' || phase === 'open-only') {
    if (!executed) {
      if (outcome === null || outcome === 'unknown' || outcome === 'succeeded') outcome = 'not-executed';
      if (verification === 'unknown') verification = 'skipped';
    }
  }
  return {
    ...evidence,
    executed,
    outcome,
    verification,
    device,
    executionPhase: phase,
    ...(submitted === null ? {} : { submitted }),
    retry: { auto: false },
  };
}

const jsonBytesOf = (value) => {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch { return 256; }
};

const DEBUG_UNCERTAIN_CODES = new Set(['state_unknown', 'restore_failed', 'timeout', 'outcome_unknown', 'device/outcome-unknown']);

/** 调试适配器看门狗轮询间隔：真实崩溃/断链后尽快推送离线事件，不等下一次 list/reset。 */
const DEBUG_ADAPTER_WATCHDOG_INTERVAL_MS = 100;

/** 持久状态记账失败后的有界退避：首次失败允许下一次观测立即补记，连续失败后指数退避并封顶，避免持续故障忙重试。 */
const PERSISTENT_STATE_RETRY_BASE_MS = 250;
const PERSISTENT_STATE_RETRY_MAX_MS = 5_000;

function persistentStateRetryDelayMs(failures) {
  if (!Number.isInteger(failures) || failures <= 1) return 0;
  const shift = Math.min(failures - 2, 10);
  return Math.min(PERSISTENT_STATE_RETRY_MAX_MS, PERSISTENT_STATE_RETRY_BASE_MS * (2 ** shift));
}

/**
 * G4：debug 五工具信封在保留 error.executed / value 结构的同时，补齐顶层四轴字段
 * （executed / outcome / verification），供 Operation 结果与外部消费者直接读取。
 * - state_unknown / timeout / outcome_unknown / device:outcome-unknown / 执行后 executed 未知 → outcome:'unknown'；
 * - 预检/校验/授权阶段 executed:false 的明确拒绝 → outcome:'not-executed'；
 * - 其余失败 → outcome:'failed'；成功 → outcome:'succeeded'。
 */
function debugEnvelopeAxes(result) {
  if (result === null || typeof result !== 'object') return result;
  const code = typeof result.error?.code === 'string' ? result.error.code : '';
  const explicitExecuted = typeof result.executed === 'boolean'
    ? result.executed
    : (typeof result.error?.executed === 'boolean' ? result.error.executed : null);
  const explicitOutcome = typeof result.outcome === 'string' ? result.outcome : null;
  const uncertain = explicitOutcome === 'unknown' || DEBUG_UNCERTAIN_CODES.has(code);
  let outcome;
  if (explicitOutcome !== null) outcome = explicitOutcome;
  else if (uncertain) outcome = 'unknown';
  else if (result.cancelled === true || code === 'cancelled') outcome = 'not-executed';
  else if (explicitExecuted === false && !uncertain) outcome = 'not-executed';
  else outcome = 'failed';
  return {
    ...result,
    executed: explicitExecuted,
    outcome,
    verification: result.verification ?? (outcome === 'unknown' ? 'unknown' : (explicitExecuted ? 'unknown' : 'skipped')),
  };
}

/** 可信客户端主体键：验证后的 token clientId（项目令牌）或 root 身份；不读请求体自报身份。 */
function principalKeyOf(ctx) {
  const identity = isPlainObject(ctx?.identity) ? ctx.identity : {};
  const kind = typeof identity.kind === 'string' ? identity.kind : 'cli';
  const actor = typeof identity.actor === 'string' ? identity.actor : 'agent';
  const clientId = Number.isInteger(ctx?.clientId) ? ctx.clientId : null;
  if (clientId !== null) return `client:${clientId}:${kind}:${actor}`;
  const record = isPlainObject(ctx?.clientRecord) ? ctx.clientRecord : null;
  const agent = record === null ? '' : String(record.agent ?? '');
  return `${identity.root === true ? 'root' : 'unregistered'}:${kind}:${actor}:${agent}`;
}


/** 内部 device/* / session/* → v2.0 建议错误码。五工具边界统一映射，旧 D1/D4 入口已删除。 */
const ERROR_MAP = Object.freeze({
  'device/unsupported': 'unsupported',
  'device/busy': 'busy',
  'device/target-absent': 'disconnected',
  'device/outcome-unknown': 'state_unknown',
  'device/not-found': 'stale_session',
  'session/closed': 'stale_session',
  'session/aborted': 'cancelled',
  'session/validation-failed': 'invalid_argument',
  'session/scope-required': 'permission_denied',
  'host/unauthorized': 'permission_denied',
});

function stageOf(details, fallback = 'preflight') {
  return typeof details?.stage === 'string' ? details.stage : fallback;
}

function nextOf(code) {
  if (code === 'permission_denied') return 'request an authorized grant and retry';
  if (code === 'stale_session' || code === 'stale_stop') return 'call debug_session open/state and retry with the current ids';
  if (code === 'needs_halt') return 'call debug_control halt first, then retry the read';
  if (code === 'busy') return 'wait for the in-flight operation, then retry';
  if (code === 'expired') return 'capture a new snapshot';
  if (code === 'state_unknown' || code === 'restore_failed') return 'inspect the target state; do not blind-resume';
  if (code === 'unsupported') return 'check debug_session capabilities';
  return 'inspect error.details and retry only if retryable';
}

/** 适配器/会话结果 → v2 错误信封；保留采集证据与 operationId。 */
function mapFailure(result, {
  stage = null,
  executed = false,
  reference = null,
  extra = {},
} = {}) {
  const details = isPlainObject(result?.error?.details) ? result.error.details : {};
  const internalCode = typeof result?.error?.code === 'string' ? result.error.code : 'device/outcome-unknown';
  let code = ERROR_MAP[internalCode] ?? 'state_unknown';
  const reason = typeof details.reason === 'string' ? details.reason : '';
  if (details.restoreFailed === true || details.restore === 'unverified') code = 'restore_failed';
  else if (reason === 'needs-halt') code = 'needs_halt';
  else if (reason === 'state-unknown') code = 'state_unknown';
  else if (reason === 'stale-stop') code = 'stale_stop';
  else if (reason === 'request-conflict') code = 'request_conflict';
  if (result?.cancelled === true) code = details.restore === 'unverified' ? 'restore_failed' : 'cancelled';
  if (result?.timeout === true || result?.error?.code === 'session/aborted') {
    code = details.restore === 'unverified' ? 'restore_failed' : (result?.timeout === true ? 'timeout' : 'cancelled');
  }
  return debugEnvelopeError(code, result?.error?.message ?? 'debug operation failed', {
    stage: stageOf(details, stage ?? 'operation'),
    executed: executed === true || details.executed === true,
    retryable: code === 'busy' || code === 'timeout' || code === 'cancelled',
    reference,
    next: nextOf(code),
    details,
    ...extra,
  });
}

/** 只接受 v2.0 五工具允许的参数键；多余键在触碰任何资源前拒绝。 */
function unknownKeyProblem(params, allowed) {
  for (const key of Object.keys(params ?? {})) {
    if (key === 'projectKey' || key === 'action') continue;
    if (!allowed.includes(key)) return key;
  }
  return null;
}

/** 逐 action 校验失败 → 统一 debugError（与 mcp-face 工具层同一张表、同一 reason）。 */
function controlProblemFailure(problem, toolName = 'debug_control') {
  const unsupported = problem.code === 'unsupported';
  return debugEnvelopeError(problem.code, problem.message, {
    stage: unsupported ? 'preflight' : 'validate',
    ...(unsupported ? { executed: false } : {}),
    ...(problem.next === undefined ? {} : { next: problem.next }),
    details: {
      reason: problem.reason,
      action: toolName,
      ...(problem.argument === undefined ? {} : { argument: problem.argument }),
      ...(problem.details === undefined ? {} : problem.details),
    },
  });
}

function controlProblemOf(params) {
  const problem = debugControlActionProblem(params);
  return problem === null ? null : controlProblemFailure(problem);
}

/** 五工具逐 action 未知参数/必填/取值约束与 tools/list oneOf 同源；unsupported 留给后端领域分支。 */
function fiveToolProblemOf(toolName, params) {
  const problem = debugFiveToolActionProblem(toolName, params);
  return problem === null ? null : controlProblemFailure(problem, toolName);
}

function freezeDeep(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

/**
 * 窗口只读投影的上限（v1.3 B1/N1）。
 *
 * 这里只处理**已有**会话记录/快照/实验的内存副本：不新建会话、不向目标发命令、
 * 不调用任何 debug 动作。上限存在的意义是窗口每次 polling 都拿一份有界摘要，
 * 而不是把服务变成第二套日志或把整份快照搬进 `devices.state`。
 */
const SHELL_OPERATION_LIMIT = 16;
const SNAPSHOT_EXCERPT_LIMITS = Object.freeze({
  registers: 24,
  variables: 8,
  tasks: 2,
  memoryBlocks: 2,
  memoryBytesPerBlock: 64,
  memoryBytes: 128,
  stackWords: 8,
  missing: 16,
  abnormalSamples: 3,
  invalidSamples: 3,
  stringChars: 96,
});

const excerptTextOf = (value) => (typeof value === 'string' && value.trim() !== ''
  ? (value.length > SNAPSHOT_EXCERPT_LIMITS.stringChars
    ? `${value.slice(0, SNAPSHOT_EXCERPT_LIMITS.stringChars)}…`
    : value)
  : null);

const hexNumber = (value) => {
  if (typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value)) return Number.parseInt(value.slice(2), 16);
  return null;
};

const hex32Of = (value) => `0x${(value >>> 0).toString(16).padStart(8, '0')}`;

/** ELF 引用表：只接受受控配置（显式 elfs / SKYLIGHT_DEBUG_ELFS / 隔离根 debug-elfs.json），不接任意路径。 */
function loadElfRegistry(env, elfs) {
  if (isPlainObject(elfs)) return { ...elfs };
  const raw = textOf(env?.SKYLIGHT_DEBUG_ELFS);
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  const home = textOf(env?.SKYLIGHT_HOME);
  if (home === null) return {};
  const file = join(resolve(home), 'debug-elfs.json');
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * @param {{
 *   enabled?: boolean,
 *   devices?: object | null,
 *   serial?: object | null,
 *   evidence?: object | null,
 *   audit?: object | null,
 *   env?: object,
 *   now?: () => number,
 *   adapterFactory?: Function | null,
 *   enumerateProbes?: Function | null,
 *   listSerialPorts?: Function | null,
 *   platform?: string,
 *   pnpQuery?: Function | null,
 *   pnpQueryTimeoutMs?: number | string | null,
 *   grants?: Array<object>,
 *   elfs?: object | null,
 *   closeTimeoutMs?: number,
 *   openTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   sessionBudget?: number | null,
 *   portGroupBudget?: number | null,
 *   clientRegistry?: object | null,
 *   flashCapability?: object | null,
 *   flash?: object | null,
 *   readFirmwareIdentity?: Function | null,
 *   inspectFirmware?: Function | null,
 * }} [options]
 */
export function createDebugToolService({
  enabled = false,
  devices = null,
  serial = null,
  evidence = null,
  audit = null,
  events = null,
  env = process.env,
  now = Date.now,
  adapterFactory = null,
  enumerateProbes = null,
  cmsisDapProvider = null,
  cmsisDapV2Provider = null,
  debugCmsisDapProvider = null,
  debugCmsisDapV2Provider = null,
  readCmsisDapV2Devices = null,
  cmsisDapV2Run = null,
  listSerialPorts = null,
  platform = process.platform,
  pnpQuery = null,
  pnpQueryTimeoutMs = null,
  cmsisEnumerationTimeoutMs = WINDOWS_CMSIS_DAP_QUERY_TIMEOUT_DEFAULT_MS,
  grants = null,
  deferLedger = false,
  elfs = null,
  closeTimeoutMs = undefined,
  openTimeoutMs = 20_000,
  requestTimeoutMs = 5_000,
  registry = null,
  sessionBudget = null,
  portGroupBudget = null,
  deviceClaims = null,
  physicalPortLock = null,
  clientRegistry = null,
  persistentSessions = null,
  flashCapability = null,
  flash = null,
  readFirmwareIdentity = null,
  inspectFirmware = null,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('createDebugToolService now 必须是函数');
  if (persistentSessions !== null && (typeof persistentSessions?.openRound !== 'function'
    || typeof persistentSessions?.endRound !== 'function')) {
    throw new TypeError('createDebugToolService persistentSessions 必须提供 openRound()/endRound()');
  }
  const persistentStore = persistentSessions;
  const launchFlashCapability = flashCapability ?? flash ?? null;
  if (launchFlashCapability !== null && typeof launchFlashCapability?.execute !== 'function') {
    throw new TypeError('createDebugToolService flashCapability 必须提供 execute()');
  }
  const firmwareIdentityReader = typeof readFirmwareIdentity === 'function'
    ? readFirmwareIdentity
    : (typeof inspectFirmware === 'function' ? inspectFirmware : null);
  if (enabled && (devices === null || typeof devices?.listDevices !== 'function')) {
    throw new TypeError('createDebugToolService 启用时需要 DeviceService');
  }
  const gateProblem = debugOpenOcdGateProblem(env);
  const active = enabled === true && gateProblem === null;
  let resolvedCmsisProvider = cmsisDapV2Provider ?? cmsisDapProvider ?? debugCmsisDapV2Provider ?? debugCmsisDapProvider ?? null;
  if (resolvedCmsisProvider === null && typeof readCmsisDapV2Devices === 'function') {
    resolvedCmsisProvider = createCmsisDapV2Provider({ readDevices: readCmsisDapV2Devices });
  }
  if (resolvedCmsisProvider === null) {
    // 生产默认：Windows 上接入真实 WinUSB/PnP 枚举 provider（不依赖测试注入）；
    // 非 Windows 保持 null，枚举返回结构化 winusb-enumeration-provider-missing。
    resolvedCmsisProvider = createDefaultCmsisDapV2Provider({
      platform,
      env,
      ...(typeof cmsisDapV2Run === 'function' ? { run: cmsisDapV2Run } : {}),
    });
  }
  const cmsisProviderConfigured = resolvedCmsisProvider !== null;
  let eventBus = events !== null && typeof events === 'object' && typeof events.publish === 'function' ? events : null;
  const positiveBudget = (value) => {
    if (Number.isInteger(value) && value > 0) return value;
    if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value.trim())) {
      const parsed = Number(value.trim());
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
    return null;
  };
  const cmsisEnumerationBudgetMs = positiveBudget(cmsisEnumerationTimeoutMs)
    ?? WINDOWS_CMSIS_DAP_QUERY_TIMEOUT_DEFAULT_MS;
  // Windows PnP 查询预算仅用于 win32 复合设备解析；非 Windows 不解析/不拦截 Windows 专属配置。
  const resolvedPnpQueryTimeoutMs = platform === 'win32' ? (() => {
    try {
      return resolveWindowsPnpQueryTimeoutMs({
        timeoutMs: pnpQueryTimeoutMs ?? undefined,
        env,
      });
    } catch (error) {
      if (error?.code !== WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE) throw error;
      return { configProblem: error };
    }
  })() : WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS;
  const resolveSessionBudget = () => {
    const configured = positiveBudget(sessionBudget)
      ?? positiveBudget(env?.[DEBUG_RESOURCE_ADMISSION.sessionBudgetEnv]);
    if (configured !== null) return { limit: configured, source: 'configured' };
    const parallelism = typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : (typeof os.cpus === 'function' ? os.cpus().length : 0);
    const totalMem = typeof os.totalmem === 'function' ? os.totalmem() : 0;
    const perSessionBytes = positiveBudget(DEBUG_RESOURCE_ADMISSION.memoryBytesPerSession);
    const cpuUnits = positiveBudget(parallelism);
    const memoryUnits = totalMem > 0 && perSessionBytes !== null ? Math.floor(totalMem / perSessionBytes) : null;
    const units = [cpuUnits, memoryUnits].filter((value) => value !== null && value > 0);
    if (units.length > 0) {
      return {
        limit: Math.min(...units),
        source: 'host-resources',
        basis: {
          parallelism: cpuUnits,
          memoryUnits,
          memoryBytesPerSession: perSessionBytes,
          totalMemoryBytes: totalMem > 0 ? totalMem : null,
        },
      };
    }
    // 无法探测 Host 实际资源时仍保留显式可配置入口；默认只放行 1 个在途/活跃会话作为
    // 保守安全底线，绝不把"预算未知"当成无限并发。
    return { limit: 1, source: 'safety-fallback-explicit-configurable' };
  };
  const resolvePortGroupBudget = () => {
    const configured = positiveBudget(portGroupBudget)
      ?? positiveBudget(env?.[DEBUG_RESOURCE_ADMISSION.portGroupBudgetEnv]);
    if (configured !== null) return { limit: configured, source: 'configured' };
    // 每个调试会话由 OpenOCD 以 tcl_port 0 占用一个独立的本机控制端口组；Host 没有可靠的
    // OS 端口组余额探测时，按同一会话预算推导端口组上限（一端口组/会话），并可显式覆盖。
    const sessionCap = resolveSessionBudget();
    return { limit: sessionCap.limit, source: 'derived-from-session-budget', basis: { sessionBudgetSource: sessionCap.source } };
  };
  const admissionBudgets = Object.freeze({
    sessionBudget: Object.freeze(resolveSessionBudget()),
    portGroupBudget: Object.freeze(resolvePortGroupBudget()),
  });
  // 零人工审批：动作判定只由 Host 的项目令牌作用域、真实目标绑定、动作影响与撤销记录决定。
  // grants / approvedGrants / env / debug-grants.json / debug-approvals.json 不再是授权来源。
  const elfRegistry = loadElfRegistry(env, elfs);
  const sessions = new Map();
  const closedSessions = new Map();
  const snapshots = new Map();
  const traces = new Map();
  const plans = new Map();
  const experiments = new Map();
  const requestCache = new Map();
  // item 253：接管相关只读状态里的已接受未结算操作台账（仅内存，不取消在途操作）。
  // 操作在进入串口/SSH/烧录执行路径前登记，Promise 落定（成功或失败）后销账；
  // 观测时按与冲突面相同的物理/会话键归属到对应设备，不把单板在途误算到另一块板。
  const ACCEPTED_OPERATION_SOURCE = 'host-accepted-operation-ledger';
  const ACCEPTED_OPERATION_LIMIT = 1024;
  const ACCEPTED_OPERATION_GAP_LIMIT = 1024;
  const acceptedOperations = new Map();
  // 台账有界淘汰/记账异常留下的持久证据缺口：按受影响设备/范围汇总，命中即保持 unknown。
  const acceptedOperationGaps = new Map();
  // 已结算操作的完成证据级别（transport-confirmed / device-executed），按设备范围汇总，
  // 供观测区分“仅本地传输确认”和“设备级完成证据”。
  const settledOperationEvidence = new Map();
  let acceptedOperationSequence = 0;
  let acceptedOperationGlobalGap = null;
  // PR-1（item 243）：已交还交接摘要按 handoffId 去重；仅进程内有界保存。
  const handoffArchive = new Map();
  const discoveredProbeIdentities = new Map();
  // 确认缺席后失效的调用方选择只移入身份约束墓碑，不丢掉原身份快照；
  // 下一次 open 仍须通过 probe-identity-changed 复核，原身份恢复可直接通过直到重新发现。
  const invalidatedProbeIdentities = new Map();
  const discoveryLookupStats = { lookups: 0, fallbackScans: 0, scannedEntries: 0, staleWritebacksRejected: 0 };
  let stopClientRevocationObserver = null;
  const generationByTarget = new Map();
  const sourceTraces = new Map();
  let adapterSequence = 0;
  // DOT-005：单一预占注册表（活跃 + 在途 + 资源不明保留占用），按唯一预占计数/互斥，
  // 不再使用固定 maxSessions 台数上限。
  const reservations = new Map();
  let reservationSequence = 0;
  let haltLeaseSequence = 0;
  let sessionSequence = 0;
  let snapshotSequence = 0;
  let stopSequence = 0;
  let traceSequence = 0;
  let planSequence = 0;
  let experimentSequence = 0;
  let handoffSequence = 0;
  const sessionRegistry = registry !== null && typeof registry?.add === 'function' ? registry : null;
  const registeredDebugChannels = new Set();

  /** ADV-003：随可信客户端注销回收其发现选择；只删该 clientId 的条目，不清存活选择、不绕过身份复核。 */
  function reclaimClientDiscoverySelections(clientIds) {
    if (!Array.isArray(clientIds) || clientIds.length === 0) return 0;
    const markers = clientIds
      .filter((clientId) => Number.isInteger(clientId))
      .map((clientId) => `\u0000client:${clientId}\u0000`);
    if (markers.length === 0) return 0;
    let removed = 0;
    for (const map of [discoveredProbeIdentities, invalidatedProbeIdentities]) {
      for (const key of [...map.keys()]) {
        for (const marker of markers) {
          if (key.includes(marker)) {
            map.delete(key);
            removed += 1;
            break;
          }
        }
      }
    }
    return removed;
  }

  if (clientRegistry !== null && typeof clientRegistry === 'object') {
    try {
      stopClientRevocationObserver = observeClientRevocations(clientRegistry, (clientIds) => {
        reclaimClientDiscoverySelections(clientIds);
      });
    } catch {
      stopClientRevocationObserver = null;
    }
  }

  // PR #9：共享物理端口互斥（item195 唯一实现）保留；授权来源是宿主连接+项目令牌，
  // 设备认领仅用于归属/时间线，不参与放行。
  if (physicalPortLock !== null && (physicalPortLock === undefined
    || typeof physicalPortLock?.acquire !== 'function'
    || typeof physicalPortLock?.release !== 'function')) {
    throw new TypeError('createDebugToolService physicalPortLock 必须提供 acquire()/release()');
  }
  const sharedPortLock = physicalPortLock ?? new PhysicalPortLock();
  const debugPhysicalLocks = new Map();
  if (deviceClaims !== null && (typeof deviceClaims?.checkProbeIdentity !== 'function'
    || typeof deviceClaims?.claimDevice !== 'function')) {
    throw new TypeError('createDebugToolService deviceClaims 必须提供 checkProbeIdentity()/claimDevice()');
  }
  const claimStore = deviceClaims ?? createDeviceClaimStore({ now });

  /**
   * G4 / G5 单卡多通道：debug 会话优先以显式 `workspaceDevSessionId`（或同目标已打开的串口会话 id）
   * 作为同一 DevSession 工作区下的 `role:'debug'` Channel 登记；没有可挂接工作区时沿用自身 sessionId。
   * 注册表条目键为该通道的全局唯一 `channelId`，避免与宿主串口会话 id 撞键。
   */
  function channelEntryOf(record) {
    if (sessionRegistry === null) return null;
    const key = record.registryEntryId ?? record.session.sessionId;
    try { return sessionRegistry.get(key, { scope: record.scope }); } catch { return null; }
  }

  function resolveDebugWorkspace(record) {
    if (sessionRegistry === null) return record.session.sessionId;
    try {
      if (record.targetWorkspaceId !== null && record.targetWorkspaceId !== undefined) {
        const direct = sessionRegistry.resolveByWorkspace(record.targetWorkspaceId, { scope: record.scope });
        if (direct !== null) return direct.devSessionId;
      }
      if (typeof sessionRegistry.resolveByTarget === 'function') {
        return sessionRegistry.resolveByTarget(record.deviceId, { scope: record.scope })?.devSessionId
          ?? record.session.sessionId;
      }
      return record.session.sessionId;
    } catch {
      return record.session.sessionId;
    }
  }

  function registerDebugChannel(record) {
    if (sessionRegistry === null) return { ok: true };
    const workspaceId = resolveDebugWorkspace(record);
    const channelId = `${record.session.sessionId}:${CHANNEL_ROLE.DEBUG}`;
    try {
      if (workspaceId === record.session.sessionId) {
        const solo = sessionRegistry.add({
          devSessionId: workspaceId,
          channelId,
          role: CHANNEL_ROLE.DEBUG,
          projectKey: record.projectKey,
          targetDeviceId: record.deviceId,
          executionHostId: null,
          generation: record.generation,
          state: 'active',
          session: record.session,
          meta: {
          projectKey: record.projectKey,
          deviceId: record.deviceId,
          openedAt: record.openedAt,
          createdAt: record.openedAt,
          origin: 'agent',
          agent: record.owner?.agent ?? null,
        },
        });
        record.registryEntryId = solo.id;
        record.workspaceDevSessionId = workspaceId;
        record.channelId = solo.channelId;
        record.devSessionId = workspaceId;
        registeredDebugChannels.add(solo.id);
        return { ok: true, channelId: solo.channelId, devSessionId: workspaceId, registryEntryId: solo.id };
      }
      const entry = sessionRegistry.addChannel({
        channelId,
        workspaceDevSessionId: workspaceId,
        role: CHANNEL_ROLE.DEBUG,
        projectKey: record.projectKey,
        targetDeviceId: record.deviceId,
        executionHostId: null,
        generation: record.generation,
        state: 'active',
        session: record.session,
        meta: {
            projectKey: record.projectKey,
            deviceId: record.deviceId,
            openedAt: record.openedAt,
            createdAt: record.openedAt,
            origin: 'agent',
            agent: record.owner?.agent ?? null,
          },
      });
      record.registryEntryId = entry.id;
      record.workspaceDevSessionId = workspaceId;
      record.channelId = entry.channelId;
      record.devSessionId = workspaceId;
      registeredDebugChannels.add(entry.id);
      return { ok: true, channelId: entry.channelId, devSessionId: workspaceId, registryEntryId: entry.id };
    } catch (error) {
      return { ok: false, problem: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * DOT-007：open 若显式挂接既有工作区，在驱动提交前复核该工作区仍存在且
   * 代次/通道身份未变化；已关闭、换绑或代次推进都按 stale_session 结构化拒绝。
   */
  function workspaceBindingAtOpen(params, scope) {
    const workspaceId = typeof params?.workspaceDevSessionId === 'string'
      && params.workspaceDevSessionId.trim() !== ''
      ? params.workspaceDevSessionId.trim()
      : null;
    if (workspaceId === null || sessionRegistry === null || typeof sessionRegistry.resolveByWorkspace !== 'function') {
      return { ok: true, workspaceId, entry: null };
    }
    let entry = null;
    try { entry = sessionRegistry.resolveByWorkspace(workspaceId, { scope }); } catch { entry = null; }
    if (entry === null || entry.projectKey !== scope.projectKey || entry.devSessionState === 'closed') {
      return {
        ok: false,
        failure: debugEnvelopeError('stale_session', '工作区不存在、已关闭或不属于当前项目', {
          stage: 'validate', executed: false,
          details: { reason: 'workspace-unavailable', workspaceDevSessionId: workspaceId },
        }),
      };
    }
    return { ok: true, workspaceId, entry, channelId: entry.channelId, generation: entry.generation };
  }

  function workspaceBindingProblem(initial, scope) {
    if (initial.ok !== true) return initial.failure;
    if (initial.entry === null) return null;
    let current = null;
    try { current = sessionRegistry.resolveByWorkspace(initial.workspaceId, { scope }); } catch { current = null; }
    if (current === null || current.projectKey !== scope.projectKey
      || current.devSessionState === 'closed'
      || current.channelId !== initial.channelId || current.generation !== initial.generation) {
      return debugEnvelopeError('stale_session', '工作区代次已变化或已关闭，旧现场失效', {
        stage: 'validate', executed: false,
        details: { reason: 'workspace-generation-changed', workspaceDevSessionId: initial.workspaceId },
      });
    }
    return null;
  }

  function unregisterDebugChannel(key) {
    if (sessionRegistry === null || typeof key !== 'string' || key === '') return;
    try { sessionRegistry.remove(key); } catch { /* host teardown best effort */ }
    registeredDebugChannels.delete(key);
  }

  function debugPersistentOperator(record, operator = null) {
    const owner = operator ?? record?.owner ?? {};
    return {
      actor: owner.actor === 'human' ? 'human' : 'agent',
      kind: typeof owner.kind === 'string' && owner.kind !== '' ? owner.kind : null,
      agent: typeof owner.agent === 'string' && owner.agent !== '' ? owner.agent : null,
      clientId: owner.clientId ?? null,
    };
  }

  /** Debug 通道按已证实目标对象关联持久会话；显式挂接串口工作区时沿用其固定归属。 */
  function openPersistentDebugRound(record) {
    if (persistentStore === null) return null;
    const identity = persistentDebugIdentity({ targetDeviceId: record.deviceId });
    let objectKey = identity.objectKey;
    let identityKind = identity.identityKind;
    let identityTrusted = identity.identityTrusted;
    let topicSessionId = null;
    const workspaceId = record.targetWorkspaceId ?? null;
    if (workspaceId !== null && typeof serial?.persistentSessionForRuntime === 'function') {
      let owner = null;
      try {
        owner = serial.persistentSessionForRuntime(workspaceId, { scope: record.scope });
      } catch {
        owner = null;
      }
      if (owner !== null && typeof owner.objectKey === 'string' && owner.objectKey !== '') {
        objectKey = owner.objectKey;
        identityKind = owner.identityKind ?? identityKind;
        identityTrusted = owner.identityTrusted !== false;
        if (owner.isDefault !== true) topicSessionId = owner.devSessionId;
      }
    }
    const result = persistentStore.openRound({
      projectKey: record.projectKey,
      objectKey,
      topicSessionId,
      identityKind,
      identityTrusted,
      role: 'debug',
      targetDeviceId: record.deviceId,
      executionHostId: null,
      runtimeSessionId: record.session.sessionId,
      channelId: record.channelId ?? `${record.session.sessionId}:${CHANNEL_ROLE.DEBUG}`,
      archive: null,
      display: {
        deviceId: record.deviceId,
        probeRef: record.probeRef ?? null,
      },
      operator: debugPersistentOperator(record),
      generation: record.generation,
      // 每次真实 Debug open 都是独立调用；显式随机操作键避免重启复用 dbg-N 时误去重。
      operationKey: `debug-open-${randomBytes(16).toString('hex')}`,
      at: record.openedAt,
    });
    record.persistent = {
      devSessionId: result.devSessionId,
      roundId: result.roundId,
      generation: Number.isInteger(result.round?.generation) ? result.round.generation : record.generation,
    };
    record.persistentRuntimeState = 'connected';
    record.persistentRuntimeRetry = null;
    return result;
  }

  function sealPersistentDebugRound(record, { reason = 'closed', at = undefined, operator = null } = {}) {
    if (persistentStore === null || record?.persistent === null || record?.persistent === undefined) return null;
    const persistent = record.persistent;
    const caller = debugPersistentOperator(record, operator);
    return persistentStore.endRound({
      devSessionId: persistent.devSessionId,
      roundId: persistent.roundId,
      runtimeSessionId: record.session.sessionId,
      expectedGeneration: persistent.generation,
      actor: caller.actor,
      agent: caller.agent,
      kind: caller.kind,
      clientId: caller.clientId,
      reason,
      at: Number.isFinite(at) ? at : now(),
    });
  }

  function retryPendingDebugPersistentClose(record, operator = null) {
    const pending = record?.persistentClosePending ?? null;
    if (pending === null || persistentStore === null || record.persistent === null || record.persistent === undefined) return null;
    try {
      const result = sealPersistentDebugRound(record, {
        reason: pending.reason,
        at: pending.at,
        operator: pending.operator ?? operator,
      });
      if (result?.ok === true || result?.reason === 'not-active') {
        record.persistentClosePending = null;
      }
      return result;
    } catch {
      return null;
    }
  }

  function recordDebugPersistentClose(record, { reason, at, operator = null }) {
    if (persistentStore === null || record?.persistent === null || record?.persistent === undefined) return;
    try {
      const result = sealPersistentDebugRound(record, { reason, at, operator });
      if (result?.ok === true || result?.reason === 'not-active') {
        record.persistentClosePending = null;
      } else if (result?.ok === false) {
        record.persistentClosePending = { reason, at, operator };
      }
    } catch (error) {
      record.persistentClosePending = {
        reason,
        at,
        operator,
        storageReason: error instanceof PersistentSessionError ? error.code : null,
      };
    }
  }

  function syncPersistentDebugState(record, observation) {
    if (persistentStore === null || record?.persistent === null || record?.persistent === undefined) return;
    if (record.closing === true || observation?.state !== 'open') return;
    const linkState = observation?.link?.state ?? 'unknown';
    const next = linkState === 'offline' ? 'error' : 'connected';
    if (record.persistentRuntimeState === next) {
      record.persistentRuntimeRetry = null;
      return;
    }
    const currentLogical = now();
    const currentWall = Date.now();
    const retry = record.persistentRuntimeRetry;
    if (isPlainObject(retry) && retry.state === next) {
      if (Number.isFinite(currentLogical) && currentLogical < retry.failedAtLogical) {
        retry.failedAtLogical = currentLogical;
      }
      if (currentWall < retry.failedAtWall) {
        retry.failedAtWall = currentWall;
      }
      const logicalElapsed = Number.isFinite(currentLogical) && Number.isFinite(retry.failedAtLogical)
        ? Math.max(0, currentLogical - retry.failedAtLogical)
        : 0;
      const wallElapsed = Math.max(0, currentWall - retry.failedAtWall);
      if (Math.max(logicalElapsed, wallElapsed) < retry.delayMs) return;
    } else if (retry !== null && retry !== undefined) {
      record.persistentRuntimeRetry = null;
    }

    let accepted = false;
    let result = null;
    try {
      result = persistentStore.onRuntimeState({
        runtimeSessionId: record.session.sessionId,
        roundId: record.persistent.roundId,
        state: next,
        generation: record.generation,
        at: currentLogical,
        detail: next === 'error' ? (observation?.link?.reason ?? 'link-offline') : null,
      });
      accepted = result?.accepted === true;
    } catch {
      // 持久摘要状态记账失败不阻断 Debug 观测与实时事件主流程。
      accepted = false;
    }

    if (accepted) {
      record.persistentRuntimeState = next;
      record.persistentRuntimeRetry = null;
      if (Number.isInteger(result?.generation) && record.persistent !== null && record.persistent !== undefined) {
        record.persistent.generation = result.generation;
      }
      return;
    }

    const failures = isPlainObject(record.persistentRuntimeRetry) && record.persistentRuntimeRetry.state === next
      ? record.persistentRuntimeRetry.failures + 1
      : 1;
    record.persistentRuntimeRetry = {
      state: next,
      failures,
      delayMs: persistentStateRetryDelayMs(failures),
      failedAtLogical: currentLogical,
      failedAtWall: currentWall,
    };
  }

  function registryIdentityProblem(record) {
    if (sessionRegistry === null) return null;
    const entry = channelEntryOf(record);
    if (entry === null) return 'channel-not-registered';
    if (entry.role !== CHANNEL_ROLE.DEBUG) return 'channel-role-mismatch';
    if (entry.projectKey !== record.projectKey) return 'channel-project-mismatch';
    if (entry.targetDeviceId !== undefined && entry.targetDeviceId !== null
      && entry.targetDeviceId !== record.deviceId) return 'channel-target-mismatch';
    if (entry.generation !== record.generation) return 'channel-generation-mismatch';
    return null;
  }


/**
 * P2 预检：短时在线窗口（ESP32-S3 深睡 ~300s、COM 口仅在线数秒）是否足够完成计划动作。
 *
 * 只读既有串口投影与设备证据报告，不触碰串口/适配器/进程，也不自动 reset/halt/改固件；
 * 仅在 `onlineWindowInsufficient` 给出执行前警告，真实 JTAG 仍须显式开门与授权。
 */
const SHORT_ONLINE_WINDOW_MS = 10_000;

function onlineWindowWarning({ projectKey, actionName, estimatedDurationMs, serialList, evidenceReport }) {
  const entries = (Array.isArray(serialList) ? serialList : []).filter((entry) => {
    if (entry === null || typeof entry !== 'object') return false;
    if (entry.sessionType !== undefined && entry.sessionType !== 'serial') return false;
    return entry.presence === 'online' || entry.state === 'open';
  });
  if (entries.length === 0) return null;
  const current = entries[0];
  const stateReason = typeof current.stateReason === 'string' ? current.stateReason : null;
  const sleepSuspected = stateReason === 'target-sleeping';
  const cycles = evidenceReport?.cycles;
  const items = Array.isArray(cycles?.items) ? cycles.items : [];
  const lastCycle = items.length > 0 ? items[items.length - 1] : null;
  const onlineAt = Number.isFinite(lastCycle?.onlineAt) ? lastCycle.onlineAt : null;
  const offlineAt = Number.isFinite(lastCycle?.offlineAt) ? lastCycle.offlineAt : null;
  let observedWindowMs = null;
  let windowSource = 'unknown';
  if (onlineAt !== null && offlineAt !== null && offlineAt > onlineAt) {
    observedWindowMs = offlineAt - onlineAt;
    windowSource = 'last-complete-cycle';
  } else if (Number.isFinite(current.lastOnlineDurationMs) && current.lastOnlineDurationMs > 0) {
    observedWindowMs = current.lastOnlineDurationMs;
    windowSource = 'last-online-duration';
  }
  const insufficient = sleepSuspected
    || (observedWindowMs !== null && observedWindowMs < Math.max(SHORT_ONLINE_WINDOW_MS, estimatedDurationMs));
  if (!insufficient) return null;
  return {
    code: 'online-window-insufficient',
    message: `目标在线窗口可能不足以完成 ${actionName}（预计 ${estimatedDurationMs}ms）`
      + (observedWindowMs !== null ? `；上次观测在线 ${observedWindowMs}ms（${windowSource}）` : '')
      + '；建议在深睡唤醒后的在线窗口内显式重试，或延长设备唤醒时间。不会自动 reset/halt/改固件。',
    actionName,
    estimatedDurationMs,
    observedWindowMs,
    windowSource,
    sleepSuspected,
    stateReason,
    requiresExplicitAuthorization: true,
    autoResetOrHalt: false,
  };
}

async function preflightOnlineWindow(ctx, scope, actionName, estimatedDurationMs) {
  if (estimatedDurationMs <= 0) return null;
  const current = actionName === 'plan'
    ? { estimatedDurationMs: DEBUG_CONTROL_ESTIMATED_DURATION_MS[actionName] ?? 0 }
    : null;
  const duration = current?.estimatedDurationMs ?? estimatedDurationMs;
  let serialList = null;
  let evidenceReport = null;
  try {
    if (serial !== null && typeof serial.listSessions === 'function') {
      serialList = serial.listSessions({ scope });
    }
  } catch {
    serialList = null;
  }
  try {
    if (evidence !== null && typeof evidence.report === 'function') {
      evidenceReport = await evidence.report({ projectKey: scope.projectKey, now: now() });
    }
  } catch {
    evidenceReport = null;
  }
  return onlineWindowWarning({
    projectKey: scope.projectKey,
    actionName,
    estimatedDurationMs: duration,
    serialList,
    evidenceReport,
  });
}


  const disabledFailure = (action = 'open') => {
    const minimalCall = DEBUG_GATE_REQUIREMENTS.minimalCalls[action] ?? DEBUG_GATE_REQUIREMENTS.minimalCalls.open;
    return debugEnvelopeError('unsupported', '真实调试默认关闭', {
      stage: 'preflight',
      executed: false,
      retryable: false,
      details: {
        reason: 'debug-disabled',
        gate: gateProblem ?? 'enabled=false',
        requiredEnv: [...DEBUG_GATE_REQUIREMENTS.requiredEnv],
        refs: DEBUG_GATE_REQUIREMENTS.refs,
        minimalCall,
      },
      next: `enable the isolated debug gate (${DEBUG_GATE_REQUIREMENTS.enableHint})`,
    });
  };

  function scopeOf(ctx, params) {
    const requested = textOf(params?.projectKey);
    const scope = isPlainObject(ctx?.scope) ? ctx.scope : null;
    // 项目令牌：projectKey 必须与绑定值逐字一致。root/global 令牌（壳/CLI）可以显式
    // 指定项目；这仍是既有“令牌定作用域”的一条路，不是第二套授权。
    if (scope !== null && scope.level === 'global' && requested !== null) {
      return { scope: { level: 'project', projectKey: requested }, projectKey: requested };
    }
    if (scope === null || scope.level !== 'project' || requested === null || scope.projectKey !== requested) {
      return {
        failure: debugEnvelopeError('permission_denied', '需要与令牌一致的项目作用域与 project 参数', {
          stage: 'authorize',
          executed: false,
          details: { reason: 'scope-mismatch' },
        }),
      };
    }
    return { scope: { level: 'project', projectKey: requested }, projectKey: requested };
  }

  function identityOf(ctx) {
    const identity = isPlainObject(ctx?.identity) ? ctx.identity : {};
    const record = isPlainObject(ctx?.clientRecord) ? ctx.clientRecord : null;
    const agent = record !== null && typeof record.agent === 'string' && record.agent.trim() !== ''
      ? record.agent.trim()
      : null;
    const clientId = Number.isInteger(ctx?.clientId) ? ctx.clientId : null;
    return {
      actor: typeof identity.actor === 'string' ? identity.actor : 'agent',
      kind: typeof identity.kind === 'string' ? identity.kind : 'cli',
      ...agent === null ? {} : { agent },
      ...clientId === null ? {} : { clientId },
    };
  }

  function recordAudit(ctx, action, outcome, code, details = {}) {
    if (audit === null || typeof audit?.recordBestEffort !== 'function') return;
    const identity = identityOf(ctx);
    const client = isPlainObject(ctx?.client) ? ctx.client : {};
    try {
      const pending = audit.recordBestEffort({
        client: {
          kind: identity.kind,
          pid: Number.isInteger(client.pid) ? client.pid : process.pid,
          ...textOf(client.name) === null ? {} : { name: textOf(client.name) },
        },
        sessionId: textOf(details.sessionId)
          ?? textOf(details.runId)
          ?? textOf(details.requestId)
          ?? 'debug',
        sessionType: 'device',
        project: typeof ctx?.scope?.projectKey === 'string' ? ctx.scope.projectKey : null,
        action,
        outcome,
        code: code ?? null,
        details: {
          ...textOf(details.runId) === null ? {} : { runId: textOf(details.runId) },
          ...textOf(details.deviceId) === null ? {} : { deviceId: textOf(details.deviceId) },
          ...textOf(details.snapshotId) === null ? {} : { snapshotId: textOf(details.snapshotId) },
          ...textOf(details.stopId) === null ? {} : { stopId: textOf(details.stopId) },
          ...Number.isInteger(details.core) ? { core: details.core } : {},
          ...textOf(details.reason) === null ? {} : { reason: textOf(details.reason) },
          ...textOf(details.stage) === null ? {} : { stage: textOf(details.stage) },
          ...textOf(details.requestId) === null ? {} : { requestId: textOf(details.requestId) },
          ...textOf(details.grantId) === null ? {} : { grantId: textOf(details.grantId) },
          ...textOf(details.grantResult) === null ? {} : { grantResult: textOf(details.grantResult) },
          ...textOf(details.elfRef) === null ? {} : { elfRef: textOf(details.elfRef) },
          ...textOf(details.resetType) === null ? {} : { resetType: textOf(details.resetType) },
          ...typeof details.executed === 'boolean' ? { executed: details.executed } : {},
          ...typeof details.driverSubmitted === 'boolean' ? { driverSubmitted: details.driverSubmitted } : {},
          ...textOf(details.receiptOutcome) === null ? {} : { receiptOutcome: textOf(details.receiptOutcome) },
          ...textOf(details.cleanupStatus) === null ? {} : { cleanupStatus: textOf(details.cleanupStatus) },
          ...typeof details.cleanupClosed === 'boolean' ? { cleanupClosed: details.cleanupClosed } : {},
          ...textOf(details.cleanupReason) === null ? {} : { cleanupReason: textOf(details.cleanupReason) },
          ...typeof details.cleanupTimedOut === 'boolean' ? { cleanupTimedOut: details.cleanupTimedOut } : {},
          ...typeof details.isolated === 'boolean' ? { isolated: details.isolated } : {},
          ...typeof details.restartRequired === 'boolean' ? { restartRequired: details.restartRequired } : {},
          ...textOf(ctx?.operationId) === null ? {} : { operationId: textOf(ctx.operationId) },
        },
      });
      if (pending !== null && typeof pending?.catch === 'function') pending.catch(() => {});
    } catch {
      // 审计写失败不改变已经发生的动作；服务层不把审计异常塞进工具信封。
    }
  }

  const instanceId = randomBytes(8).toString('hex');
  const ledgerHome = textOf(env?.SKYLIGHT_HOME);
  const ledgerFile = active && ledgerHome !== null
    ? join(resolve(ledgerHome), 'debug-request-ledger.json')
    : null;
  const ledgerEntries = new Map();
  // 登记序号、会话号及代次都可能在重启后重新分配。旧进程未决项只用于
  // 阻止重放，不把别的主体的引用、结果或参数返回给新登记的客户端。
  const unresolvedAfterRestart = new Set();
  function restartKey(project, target, id) {
    return JSON.stringify([project, target.split(/:session:|:probe:/, 1)[0], id]);
  }
  let ledgerPersistError = null;
  let ledgerLoadError = null;
  const UNCERTAIN_OUTCOME_CODES = new Set(['state_unknown', 'restore_failed', 'timeout', 'cancelled', 'disconnected']);

  function ledgerErrorValue(error) {
    return {
      at: now(),
      message: error?.message ?? String(error),
      code: typeof error?.code === 'string' ? error.code : null,
    };
  }

  function ledgerSnapshot() {
    return [...ledgerEntries.values()].map((entry) => ({ ...entry }));
  }

  // The pipe may still be contested during service construction. Only the
  // first writer in this home can load a snapshot and keep it through dispose.
  const lockFile = ledgerFile + '.lock';
  let ownsLedger = false;
  let disposing = false;
  function acquireLedger() {
    if (ledgerFile === null || ownsLedger || ledgerLoadError || disposing) return;
    try {
      mkdirSync(dirname(ledgerFile), { recursive: true });
      try {
        writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
        ownsLedger = true;
      } catch (error) {
        // 同进程遗留的锁文件（上一轮测试异常中断）不是另一进程持有：核对 pid，
        // 若就是当前进程且台账可读，则接管，避免整个单进程测试套件级联失败。
        if (error?.code !== 'EEXIST' || deferLedger) throw error;
        let owner = null;
        try { owner = Number(readFileSync(lockFile, 'utf8').trim()); } catch { throw error; }
        if (owner !== process.pid) throw error;
        loadRequestLedger();
        ownsLedger = true;
        return;
      }
    } catch (error) {
      ledgerLoadError = { ...ledgerErrorValue(error), ledger: ledgerFile };
      return;
    }
    loadRequestLedger();
  }

  function persistRequestLedger() {
    if (ledgerLoadError || (ledgerFile !== null && !ownsLedger)) {
      return { ok: false, error: ledgerLoadError ?? { message: 'ledger-not-owned' } };
    }
    if (ledgerFile === null) return { ok: true, skipped: true };
    const temp = `${ledgerFile}.${instanceId}.tmp`;
    try {
      mkdirSync(dirname(ledgerFile), { recursive: true });
      writeFileSync(temp, `${JSON.stringify({ v: 1, entries: ledgerSnapshot() })}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(temp, ledgerFile);
      ledgerPersistError = null;
      return { ok: true };
    } catch (error) {
      ledgerPersistError = ledgerErrorValue(error);
      try { unlinkSync(temp); } catch { /* 临时文件可能尚未创建 */ }
      return { ok: false, error: ledgerPersistError };
    }
  }

  /**
   * 进程重启对账：隔离根台账保存未确认（在途/未知/部分）请求。上一个实例留下的在途项
   * 标成 unknown，同号重试先对账、不自动重放；已终态结果仍由本进程 requestCache 提供。
   * 台账不可读/形状损坏时保持 fail-closed：不把它当空台账继续执行有副作用动作。
   */
  function loadRequestLedger() {
    if (!ownsLedger) return;
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(ledgerFile, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      ledgerLoadError = { ...ledgerErrorValue(error), ledger: ledgerFile };
      return;
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.entries)) {
      ledgerLoadError = { at: now(), message: 'ledger-shape-invalid', code: null, ledger: ledgerFile };
      return;
    }
    const rows = parsed.entries;
    const loaded = new Map();
    for (const row of rows) {
      if (!isPlainObject(row) || typeof row.key !== 'string' || typeof row.digest !== 'string') {
        ledgerLoadError = { at: now(), message: 'ledger-entry-invalid', code: null, ledger: ledgerFile };
        return;
      }
      if (row.state === 'done') continue;
      const previousState = typeof row.state === 'string' && row.state !== '' ? row.state : 'unknown';
      const state = previousState === 'partial' ? 'partial' : 'unknown';
      const entry = {
        key: row.key,
        digest: row.digest,
        requestId: textOf(row.requestId) ?? null,
        action: textOf(row.action) ?? null,
        operationId: textOf(row.operationId) ?? null,
        targetKey: textOf(row.targetKey) ?? null,
        instanceId,
        state,
        outcome: textOf(row.outcome) ?? (previousState === 'running' ? 'in-flight' : state),
        code: textOf(row.code) ?? null,
        reason: textOf(row.reason) ?? null,
        reference: textOf(row.reference) ?? textOf(row.operationId) ?? null,
        restore: textOf(row.restore) ?? null,
        after: textOf(row.after) ?? null,
        captureStatus: textOf(row.captureStatus) ?? null,
        warning: textOf(row.warning) ?? null,
        executed: typeof row.executed === 'boolean' ? row.executed : null,
        driverSubmitted: typeof row.driverSubmitted === 'boolean' ? row.driverSubmitted : null,
        isolated: typeof row.isolated === 'boolean' ? row.isolated : null,
        restartRequired: typeof row.restartRequired === 'boolean' ? row.restartRequired : null,
        cleanup: isPlainObject(row.cleanup) ? row.cleanup : null,
        createdAt: Number.isInteger(row.createdAt) ? row.createdAt : now(),
        reconciledAt: Number.isInteger(row.reconciledAt) ? row.reconciledAt : now(),
        reconcileReason: textOf(row.reconcileReason)
          ?? (row.instanceId === instanceId ? 'previous-instance-in-flight' : 'previous-process-in-flight'),
      };
      loaded.set(entry.key, entry);
      const project = entry.key.split('\u0000')[1];
      if (project && entry.targetKey && entry.requestId) {
        unresolvedAfterRestart.add(restartKey(project, entry.targetKey, entry.requestId));
      }
    }
    for (const [key, entry] of loaded) ledgerEntries.set(key, entry);
    const persisted = persistRequestLedger();
    if (persisted.ok !== true) ledgerLoadError = { ...persisted.error, ledger: ledgerFile };
  }

  function reconcileLedgerEntry(entry, id) {
    const cleanup = isPlainObject(entry.cleanup) ? entry.cleanup : null;
    const isolated = entry.isolated === true || (cleanup !== null && cleanup.ok === false);
    return debugEnvelopeError('state_unknown', `请求 ${id} 在进程重启/上一实例中未确认，需先对账，不自动重放`, {
      stage: 'operation',
      executed: entry.executed === false ? false : true,
      retryable: false,
      reference: entry.reference ?? entry.operationId ?? null,
      ...cleanup !== null ? { cleanup } : {},
      ...isolated ? { isolated: true, restartRequired: true } : {},
      ...cleanup !== null && typeof entry.outcome === 'string' ? { outcome: entry.outcome } : {},
      details: {
        reason: 'operation-reconciliation-required',
        requestId: id,
        operationId: entry.operationId ?? null,
        reconciled: true,
        previousState: entry.state,
        outcome: entry.outcome ?? entry.state,
        recordedCode: entry.code ?? null,
        recordedReason: entry.reason ?? null,
        reconcileReason: entry.reconcileReason ?? 'unknown-operation',
        action: entry.action ?? null,
        ...entry.executed === undefined || entry.executed === null ? {} : { executed: entry.executed },
        ...entry.driverSubmitted === undefined || entry.driverSubmitted === null ? {} : { driverSubmitted: entry.driverSubmitted },
        ...entry.isolated === undefined || entry.isolated === null ? {} : { isolated: entry.isolated },
        ...entry.restartRequired === undefined || entry.restartRequired === null ? {} : { restartRequired: entry.restartRequired },
        ...cleanup === null ? {} : { cleanup },
        ...entry.restore == null ? {} : { restore: entry.restore },
        ...entry.after == null ? {} : { after: entry.after },
        ...entry.captureStatus == null ? {} : { captureStatus: entry.captureStatus },
      },
      next: 'reconcile the recorded operation and device state before issuing a new requestId',
    });
  }

  function restoreStateOf(result, details, value) {
    if (typeof details.restore === 'string') return details.restore;
    if (typeof result?.restore === 'string') return result.restore;
    if (typeof result?.restoreStatus === 'string') return result.restoreStatus;
    if (isPlainObject(result?.restore) && typeof result.restore.status === 'string') return result.restore.status;
    if (typeof value.restore === 'string') return value.restore;
    if (isPlainObject(value.restore) && typeof value.restore.status === 'string') return value.restore.status;
    return null;
  }

  function captureStatusOf(result, details, value) {
    for (const candidate of [
      details.captureStatus,
      result?.captureStatus,
      typeof result?.capture === 'string' ? result.capture : null,
      value.captureStatus,
      typeof value.capture === 'string' ? value.capture : null,
    ]) {
      if (typeof candidate === 'string' && candidate !== '') return candidate;
    }
    return null;
  }

  /**
   * 按执行确定性决定台账保留：
   * - 明确完成且无未决副作用（成功或执行前确定拒绝）才可删除；
   * - restore_failed / after:unknown / restore:unverified / partial / 超时 / 取消 / 断连 /
   *   异常等可能已执行或结果未确认的结果必须保留，并带 unknown/partial 标记与可复查引用。
   */
  function ledgerOutcomeOf(result) {
    const error = isPlainObject(result?.error) ? result.error : null;
    const details = isPlainObject(error?.details) ? error.details : {};
    const value = isPlainObject(result?.value) ? result.value : {};
    const cleanup = isPlainObject(result?.cleanup) ? result.cleanup
      : (isPlainObject(details.cleanup) ? details.cleanup : null);
    const restore = restoreStateOf(result, details, value);
    const rawAfter = typeof details.after === 'string' ? details.after
      : typeof result?.after === 'string' ? result.after
        : typeof value.after === 'string' ? value.after : null;
    const after = rawAfter ?? (typeof value.state === 'string' ? value.state : null);
    const captureStatus = captureStatusOf(result, details, value);
    const warning = typeof details.warning === 'string' ? details.warning
      : typeof result?.warning === 'string' ? result.warning : null;
    const restoreFailed = details.restoreFailed === true || result?.restoreFailed === true
      || restore === 'unverified' || restore === 'unknown';
    const partial = captureStatus === 'partial';
    const afterUnknown = rawAfter === 'unknown' || value.state === 'unknown';
    const uncertain = restoreFailed || afterUnknown || partial || warning === 'manual-intervention-required'
      || warning === 'stop-ownership-unconfirmed' || warning === 'stop-ownership-lost'
      || (typeof details.reason === 'string'
        && /unknown|unconfirmed|unverified|timeout|cancel|disconnect|link|restore|partial/i.test(details.reason));
    const code = typeof error?.code === 'string' ? error.code : (result?.ok === true ? null : 'state_unknown');
    const reason = typeof details.reason === 'string' ? details.reason : null;
    const reference = textOf(error?.reference) ?? textOf(result?.reference)
      ?? textOf(result?.operationId) ?? textOf(details.operationId) ?? null;
    const executed = error?.executed === true || result?.executed === true;
    const driverSubmitted = details.driverSubmitted === true || result?.driverSubmitted === true
      || (executed && result?.driverSubmitted !== false);
    const isolated = result?.isolated === true || details.isolated === true
      || (cleanup !== null && cleanup.ok === false);
    const restartRequired = result?.restartRequired === true || details.restartRequired === true || isolated;
    // 提交前取消且确认无副作用：不启动过驱动/不触碰硬件，不是待对账的未知副作用。
    const preSubmitNoSideEffect = result?.ok !== true && executed === false && driverSubmitted === false
      && (cleanup?.noSideEffect === true
        || (result?.driverSubmitted === false && details.receiptOutcome === 'not-executed'));
    const metadata = { executed, driverSubmitted, isolated, restartRequired, cleanup };
    if (result?.ok === true) {
      if (!uncertain) return { retain: false };
      return {
        retain: true,
        state: partial ? 'partial' : 'unknown',
        outcome: partial ? 'partial' : (restoreFailed ? 'restore_failed' : 'unknown'),
        code: 'state_unknown',
        reason: reason ?? 'unresolved-result',
        reference,
        restore,
        after,
        captureStatus,
        warning,
        ...metadata,
      };
    }
    if (preSubmitNoSideEffect) return { retain: false };
    const uncertainCode = code !== null && UNCERTAIN_OUTCOME_CODES.has(code);
    if (!uncertain && !executed && !uncertainCode) return { retain: false };
    let outcome;
    if (partial) outcome = 'partial';
    else if (reason === 'operation-threw' || reason === 'adapter-threw') outcome = 'exception';
    else if (restoreFailed) outcome = 'restore_failed';
    else if (cleanup !== null && cleanup.ok === false) outcome = 'unknown';
    else if (code === 'timeout') outcome = 'timeout';
    else if (code === 'cancelled') outcome = 'cancelled';
    else if (code === 'disconnected') outcome = 'disconnected';
    else outcome = code ?? 'unknown';
    return {
      retain: true,
      state: partial ? 'partial' : 'unknown',
      outcome,
      code,
      reason,
      reference,
      restore,
      after,
      captureStatus,
      warning,
      ...metadata,
    };
  }

  /**
   * 同主体同项目同目标同请求号：同参数回原结果，参数不同报 request_conflict；
   * 在途不可淘汰；进程重启后的未确认项先对账、不自动重放；台账落盘失败 fail-closed。
   */
  async function idempotent({ ctx, projectKey, targetKey = 'default', requestId, action, params, run }) {
    const id = textOf(requestId);
    if (id === null) {
      return debugEnvelopeError('invalid_argument', '有副作用的动作必须提供 requestId', {
        stage: 'validate',
        details: { reason: 'request-id-required', action },
      });
    }
    if (disposing) return debugEnvelopeError('busy', 'Host closing', { executed: false });
    acquireLedger();
    if (ledgerLoadError !== null) {
      return debugEnvelopeError('state_unknown', '幂等台账不可读，拒绝在未对账情况下执行有副作用操作', {
        stage: 'operation',
        executed: false,
        retryable: false,
        details: {
          reason: 'request-ledger-unreadable',
          action,
          requestId: id,
          ledger: ledgerFile,
          loadError: { ...ledgerLoadError },
        },
        next: 'inspect or repair the isolated ledger file before retrying; do not assume no unknown request exists',
      });
    }
    const principal = principalKeyOf(ctx);
    const key = `${principal}\u0000${projectKey}\u0000${String(targetKey ?? 'default')}\u0000${id}`;
    const digest = createHash('sha256').update(canonicalJson({ action, params })).digest('hex');
    const existing = requestCache.get(key);
    if (existing !== undefined) {
      if (existing.digest !== digest) {
        return debugEnvelopeError('request_conflict', '同一 requestId 已被不同参数使用', {
          stage: 'validate',
          executed: existing.state === 'done',
          reference: existing.operationId ?? null,
          details: { reason: 'request-conflict', requestId: id, action },
        });
      }
      if (existing.state === 'running') {
        return debugEnvelopeError('busy', '同一 requestId 的操作仍在进行中', {
          stage: 'operation',
          executed: true,
          retryable: true,
          reference: existing.operationId ?? null,
          details: { reason: 'request-in-progress', requestId: id },
        });
      }
      return existing.result;
    }
    const ledgerEntry = ledgerEntries.get(key) ?? null;
    if (ledgerEntry !== null) {
      if (ledgerEntry.digest !== digest) {
        return debugEnvelopeError('request_conflict', '同一 requestId 已被不同参数使用', {
          stage: 'validate',
          executed: true,
          reference: ledgerEntry.operationId ?? null,
          details: { reason: 'request-conflict', requestId: id, action, reconciled: true },
        });
      }
      return reconcileLedgerEntry(ledgerEntry, id);
    }
    if (unresolvedAfterRestart.has(restartKey(projectKey, String(targetKey), id))) {
      return debugEnvelopeError('state_unknown', '上次 Host 有同项目、设备和请求号的未决操作，请先对账', {
        stage: 'operation', executed: false, retryable: false,
        details: { reason: 'operation-reconciliation-required', requestId: id },
      });
    }
    const operationId = textOf(ctx?.operationId);
    const entry = { digest, state: 'running', result: null, operationId };
    requestCache.set(key, entry);
    const stored = {
      key, digest, requestId: id, action, operationId: operationId ?? null, targetKey: String(targetKey ?? 'default'),
      instanceId, pid: process.pid, state: 'running',
      outcome: 'in-flight', code: null, reason: null, reference: operationId ?? null,
      restore: null, after: null, captureStatus: null, warning: null,
      executed: null, driverSubmitted: null, isolated: null, restartRequired: null, cleanup: null,
      createdAt: now(), reconciledAt: null, reconcileReason: null,
    };
    ledgerEntries.set(key, stored);
    const registered = persistRequestLedger();
    if (registered.ok !== true) {
      requestCache.delete(key);
      ledgerEntries.delete(key);
      return debugEnvelopeError('state_unknown', '幂等台账无法持久化，拒绝在未登记情况下执行有副作用操作', {
        stage: 'operation',
        executed: false,
        retryable: false,
        reference: operationId ?? null,
        details: {
          reason: 'request-ledger-persist-failed',
          action,
          requestId: id,
          ledger: ledgerFile,
          isolated: true,
          persistError: registered.error ?? null,
        },
        next: 'repair the isolated home/ledger path, then retry; the request was not registered or executed',
      });
    }
    while (requestCache.size > DEBUG_LIMITS.requestCacheSize) {
      const oldestKey = [...requestCache.entries()].find(([, value]) => value.state !== 'running')?.[0];
      if (oldestKey === undefined) break;
      requestCache.delete(oldestKey);
    }
    let result;
    try {
      result = await run();
    } catch (error) {
      result = debugEnvelopeError('state_unknown', `调试操作异常：${error?.message ?? error}`, {
        stage: 'operation', executed: true, reference: operationId ?? null,
        details: { reason: 'operation-threw', error: error?.message ?? String(error) },
      });
    }
    entry.state = 'done';
    const outcome = ledgerOutcomeOf(result);
    if (outcome.retain) {
      ledgerEntries.set(key, {
        ...stored,
        instanceId,
        state: outcome.state,
        outcome: outcome.outcome,
        code: outcome.code ?? null,
        reason: outcome.reason ?? null,
        reference: outcome.reference ?? operationId ?? null,
        restore: outcome.restore ?? null,
        after: outcome.after ?? null,
        captureStatus: outcome.captureStatus ?? null,
        warning: outcome.warning ?? null,
        executed: outcome.executed ?? null,
        driverSubmitted: outcome.driverSubmitted ?? null,
        isolated: outcome.isolated ?? null,
        restartRequired: outcome.restartRequired ?? null,
        cleanup: outcome.cleanup ?? null,
        reconciledAt: null,
        reconcileReason: null,
      });
    } else {
      ledgerEntries.delete(key);
    }
    const persisted = persistRequestLedger();
    if (persisted.ok !== true) {
      if (!outcome.retain) {
        // 落盘仍可能保留旧的在途记录：内存中也保留保守 unknown 标记，不把未持久化当已清理。
        ledgerEntries.set(key, {
          ...stored,
          instanceId,
          state: 'unknown',
          outcome: 'ledger-persist-failed',
          code: 'state_unknown',
          reason: 'request-ledger-persist-failed',
          reference: operationId ?? null,
          reconciledAt: null,
          reconcileReason: null,
        });
      }
      const persistErrorDetail = {
        message: persisted.error?.message ?? 'ledger persist failed',
        code: persisted.error?.code ?? null,
        ledger: ledgerFile,
      };
      if (result?.ok === false && isPlainObject(result.error)) {
        result = {
          ...result,
          error: {
            ...result.error,
            details: { ...(result.error.details ?? {}), ledgerPersistError: persistErrorDetail },
          },
        };
      } else {
        result = { ...result, warning: 'request-ledger-persist-failed', ledgerPersistError: persistErrorDetail };
      }
    }
    entry.result = result;
    // 预检/资源准入的可重试 busy 拒绝未触碰硬件：不留在内存幂等缓存里，释放资源后
    // 同一 requestId 可重试并成功；台账本身已按 ledgerOutcomeOf 删除该未执行项。
    const offlinePreflightRejection = result?.ok === false && result?.executed !== true
      && (result?.error?.details?.offline === true || result?.error?.details?.deviceOffline === true);
    const admissionRejection = offlinePreflightRejection
      || (result?.ok === false && result?.executed !== true
        && result?.error?.code === 'busy'
        && result?.error?.details?.reason === 'session-taken-over')
      || (result?.ok === false && result?.executed !== true
        && (result?.retryable === true || result?.error?.retryable === true)
        && result?.error?.code === 'busy'
        && ['resource-budget-exhausted', 'port-group-in-use', 'resource-in-use', 'open-in-flight'].includes(result?.error?.details?.reason));
    if (admissionRejection && requestCache.get(key) === entry) requestCache.delete(key);
    return result;
  }

  function nextGeneration(projectKey, deviceId) {
    const key = `${projectKey}\u0000${deviceId}`;
    const next = (generationByTarget.get(key) ?? 0) + 1;
    generationByTarget.set(key, next);
    return next;
  }

  function closingProblem(record) {
    if (record?.closing !== true && record?.session?.state !== 'closing') return null;
    return debugEnvelopeError('stale_session', '会话正在关闭，不接受新命令', {
      stage: 'validate', executed: false,
      details: { reason: 'session-closing', sessionId: record?.session?.sessionId ?? null },
    });
  }

  /**
   * N5：把分派器上下文里的取消意图转成真正的 AbortSignal 传给 DebugSession。
   *
   * 背景：F2 操作登记表把五工具动作都归为 `finish` 类（`FINISH_OPERATION_ACTIONS` 含
   * `DEBUG_ACTION_LIST`）——外部 `signal` 中止时只置 `cancelRequested=true`，**不 abort `ctx.signal`**，
   * 以便 capture 恢复/close 等在安全点收尾。因此服务层不能只透传 `ctx.signal`：在每条
   * 只读/普通会话命令的 execute 里，若 `ctx.cancelRequested?.()` 已为真或随后变真，立刻
   * abort 本地 signal 并调用 `session.cancel`，保证状态查询与 run 前的链路复核**在 status
   * 期间 cancel 时能真正中止**，同时不改动分派器策略本身（不影响 close/capture 的 finish 语义）。
   */
  function executeCancellable(record, args, ctx, { allowDuringClosing = false, skipCancelSignal = false } = {}) {
    if (skipCancelSignal || typeof ctx?.cancelRequested !== 'function') {
      return executeSessionCommand(record, args, { allowDuringClosing });
    }
    const controller = new AbortController();
    if (ctx.cancelRequested()) controller.abort();
    if (ctx?.signal?.aborted === true) controller.abort();
    const pending = executeSessionCommand(record, { ...args, signal: controller.signal }, { allowDuringClosing });
    if (!controller.signal.aborted) {
      const iv = setInterval(() => {
        if (ctx.cancelRequested?.() === true) {
          clearInterval(iv);
          if (!controller.signal.aborted) controller.abort();
        }
      }, 20);
      iv.unref?.();
      void pending.finally(() => clearInterval(iv)).catch(() => {});
    }
    return pending;
  }

  /**
   * N5：所有经会话下发到适配器的请求统一入口（含 `state` 刷新的链路复核、run/capture 前的
   * `state`（内部先发 `targets`）链路复核、控制/采集/断点与 close 清理）。
   *
   * 关键点：
   * 1. `closingProblem` 检查与 `record.session.execute(args)` 之间**没有 await**，在同一
   *    JS turn 内原子完成：`DebugSession.execute` 同步登记 `#current` 与命令计数/取消句柄，
   *    因此 close 一旦置 `closing=true` 并跑 `cancelAndWait`，要么能看到并取消这条在途请求，
   *    要么新请求在进 `session.execute` 前就被 `session-closing` 拒绝，绝不会与 close 自身的
   *    断点清理 `session.execute` 撞出 `command-in-flight`（孤儿请求/状态错乱根因）。
   * 2. 在途 Promise 同时登记到 `record.inFlight` 与 `DebugSession.#current`；取消经
   *    `ctx.signal`（调用方取消）或 `session.cancel`/`close`（会话取消）到达适配器安全点。
   * 3. 保持只读性：本函数只传 method/params 给适配器，不引入隐式 halt/复位。
   */
  // 只作为会话/在途租约的身份，不再作为服务级计数来判断单次暂停归属。
  async function executeSessionCommand(record, args, { allowDuringClosing = false } = {}) {
    const closing = closingProblem(record);
    if (closing !== null && !allowDuringClosing) return closing;
    if (record.session.state !== 'open') {
      if (!allowDuringClosing) {
        return debugEnvelopeError('stale_session', '会话不在 open 状态，不接受新命令', {
          stage: 'validate', executed: false,
          details: { reason: record.session.state === 'isolated' ? 'session-isolated' : 'session-closed', sessionId: record.session.sessionId },
        });
      }
      // close 收尾阶段若会话已进入 isolated，不要再向已关闭/隔离会话派发清理命令。
      return debugEnvelopeError('stale_session', '会话已非 open 状态，跳过关闭清理命令', {
        stage: 'close', executed: false,
        details: { reason: 'session-closing', sessionId: record.session.sessionId },
      });
    }
    const lockProblem = registryIdentityProblem(record);
    if (lockProblem !== null) {
      return debugEnvelopeError('stale_session', '调试通道身份/代次已变化，命令已拒绝', {
        stage: 'validate', executed: false,
        details: { reason: lockProblem, sessionId: record.session.sessionId, expectedGeneration: record.generation },
      });
    }
    const pending = record.session.execute(args);
    // execute() 同步登记 #current 后才返回 Promise；这里读取同一命令序列号作为本会话租约身份。
    const running = record.session.summary?.().command ?? null;
    const lease = Object.freeze({
      sessionId: record.session.sessionId,
      deviceId: record.deviceId,
      channelId: record.channelId ?? null,
      generation: record.generation,
      runId: record.runId,
      operationId: running?.operationId ?? (typeof args?.operationId === 'string' ? args.operationId : null),
      sequence: Number.isInteger(running?.sequence) ? running.sequence : null,
      closing: allowDuringClosing === true,
    });
    record.inFlight = pending;
    record.inFlightLease = lease;
    try {
      return await pending;
    } finally {
      if (record.inFlight === pending) {
        record.inFlight = null;
        record.inFlightLease = null;
      }
    }
  }

  /** 在一次控制/采集底层请求期间登记在途 Promise，close 用同一状态取消并等待清理结束。 */
  function executeTracked(record, args) {
    return executeSessionCommand(record, args);
  }

  function completeRunSafe(record, outcome) {
    try {
      devices.completeRun({ scope: record.scope, runId: record.runId, outcome, endedAt: now() });
    } catch {
      // 运行记录收尾失败不改变已观察到的硬件/会话事实。
    }
  }

  function firmwareFingerprintOf(source) {
    if (!isPlainObject(source)) return null;
    const fw = source.firmware;
    if (typeof fw === 'string' && fw.trim() !== '') return fw.trim();
    if (isPlainObject(fw)) {
      const parts = [fw.sha256, fw.buildId, fw.hash, fw.id, fw.version]
        .filter((value) => typeof value === 'string' && value.trim() !== '');
      if (parts.length > 0) return parts.join('|');
    }
    for (const key of ['firmwareHash', 'firmwareBuildId', 'firmwareId', 'buildId']) {
      const value = textOf(source[key]);
      if (value !== null) return value;
    }
    return null;
  }

  /**
   * S3：reset 或已证实固件变化后创建新 runId；旧计划/实验预期失效（stale），
   * 历史快照保留旧 runId 可读但不再是当前运行的控制凭据。
   */
  function rotateRun(record, reason) {
    const previousRunId = record.runId;
    try {
      devices.completeRun({ scope: record.scope, runId: previousRunId, outcome: 'stopped', endedAt: now() });
    } catch {
      // 旧运行收尾失败不阻止创建新 run；下文仍以新 runId 隔离。
    }
    const bootEpoch = (Number.isInteger(record.bootEpoch) ? record.bootEpoch : 0) + 1;
    const run = devices.createRun({
      scope: record.scope,
      deviceId: record.deviceId,
      bootEpoch,
      startedAt: now(),
      now: now(),
    });
    record.previousRunIds = [...(record.previousRunIds ?? []), previousRunId];
    record.runId = run.runId;
    record.bootEpoch = bootEpoch;
    record.runRotation = { previousRunId, runId: run.runId, reason, at: now() };
    let stalePlans = 0;
    for (const plan of plans.values()) {
      if (plan.sessionId === record.session.sessionId && plan.runId === previousRunId
        && (plan.state === 'planned' || plan.state === 'armed')) {
        plan.state = 'stale';
        plan.staleReason = `run-${reason}`;
        plan.staleAt = now();
        stalePlans += 1;
      }
    }
    const cancelledExperiments = [];
    for (const experiment of experiments.values()) {
      if (experiment.sessionId === record.session.sessionId && experiment.runId === previousRunId
        && !['completed', 'timed_out', 'cancelled', 'failed'].includes(experiment.state)) {
        cancelExperiment(experiment, `run-${reason}`);
        cancelledExperiments.push(experiment.experimentId);
      }
    }
    return { run, previousRunId, bootEpoch, stalePlans, cancelledExperiments };
  }

  function nextStop(reason, owner, core, { before, after, haltedByUs, at = now() }) {
    return {
      stopId: `stop-${++stopSequence}`,
      reason,
      owner,
      at,
      cores: {
        [core]: { before, after, haltedByUs: haltedByUs === true, at },
      },
    };
  }

  /** PR-1（item 243）：接管期临时断点台账；与 Agent 原有 record.breakpoints 分开保存。 */
  function takeoverTempStateOf(record) {
    if (!(record.takeoverTemporaryBreakpoints instanceof Map)) record.takeoverTemporaryBreakpoints = new Map();
    if (!Array.isArray(record.takeoverTemporaryCreated)) record.takeoverTemporaryCreated = [];
    if (!Array.isArray(record.takeoverTemporaryRemoved)) record.takeoverTemporaryRemoved = [];
    if (!Number.isInteger(record.takeoverBreakpointSeq)) record.takeoverBreakpointSeq = 0;
    return {
      active: record.takeoverTemporaryBreakpoints,
      created: record.takeoverTemporaryCreated,
      removed: record.takeoverTemporaryRemoved,
    };
  }

  /** PR-1 复审：交还清理重试期间保留同一次停机现场的临时断点归属证据。 */
  function clearTakeoverCleanupOwnership(record) {
    record.takeoverCleanupOwnership = null;
  }

  /** 有效清理归属快照只在同一现场（stopId/coreState 未变）时可用。 */
  function validTakeoverCleanupOwnershipOf(record) {
    const existing = record.takeoverCleanupOwnership;
    if (existing === null || existing === undefined) return null;
    const stopId = record.stop?.stopId ?? null;
    const coreState = record.lastCores?.[0]?.state ?? 'unknown';
    return existing.stopId === stopId && existing.coreState === coreState ? existing : null;
  }

  /**
   * 清理前占用快照。首次 release 部分清理失败后重试仍沿用同一份归属（即使命中的
   * 临时断点已从 active 移除）；单步/恢复/新停机现场会使旧快照失效并重新捕获。
   */
  function takeoverCleanupOwnershipFor(record, tempState) {
    const existing = validTakeoverCleanupOwnershipOf(record);
    if (existing !== null) return existing;
    const ownership = {
      stopId: record.stop?.stopId ?? null,
      coreState: record.lastCores?.[0]?.state ?? 'unknown',
      original: [...record.breakpoints.values()].map((item) => ({ ...item })),
      temporary: [...tempState.active.values()].map((item) => ({ ...item })),
      capturedAt: now(),
    };
    record.takeoverCleanupOwnership = ownership;
    return ownership;
  }

  function rememberHandoff(entry) {
    handoffArchive.set(entry.handoffId, entry);
    while (handoffArchive.size > DEBUG_LIMITS.requestCacheSize) {
      const oldestKey = handoffArchive.keys().next().value;
      handoffArchive.delete(oldestKey);
    }
  }

  function breakpointSummaryOf(item) {
    return {
      handle: item.handle,
      address: item.address,
      length: item.length,
      type: item.type ?? 'hw',
      ...item.temporary === true ? { temporary: true } : {},
    };
  }

  /** 记录一次停止并写入有界事件流（断点/观察点/step/reset 命中都带 stopId）。 */
  /** 运行→停止的原因只能从自有断点地址/观察点事实推断；推断不了就写 halted，不冒充命中。 */
  function haltReasonFor(record, pc, { ownership = null } = {}) {
    const normalized = typeof pc === 'string' && pc !== '' ? pc.toLowerCase() : null;
    const originals = ownership?.original ?? [...record.breakpoints.values()];
    const temporaries = ownership?.temporary ?? [...takeoverTempStateOf(record).active.values()];
    const breakpoint = originals.find((item) => normalized !== null && item.address === normalized);
    if (breakpoint !== undefined) {
      return { reason: 'breakpoint_hit', handle: breakpoint.handle, address: breakpoint.address };
    }
    if (normalized !== null) {
      const temporary = temporaries.find((item) => item.address === normalized);
      if (temporary !== undefined) {
        return {
          reason: 'breakpoint_hit',
          handle: temporary.handle,
          address: temporary.address,
          temporary: true,
        };
      }
    }
    if (record.watchpoints.size > 0) {
      return { reason: 'watchpoint_or_halt', watchpoints: [...record.watchpoints.keys()] };
    }
    return { reason: 'halted', pc: normalized };
  }

  function recordHaltTransition(record, { before, after, pc, source = 'state', ownership = null }) {
    if (before !== 'running' || after !== 'halted') return null;
    // 首次 running -> halted 统一选取有效清理归属快照（release 重试/只读 state
    // 刷新/capture 预检同口径），先按本次有效 PC 归因，再由 recordStop 消费快照。
    const effectiveOwnership = ownership ?? validTakeoverCleanupOwnershipOf(record);
    const reason = haltReasonFor(record, pc, { ownership: effectiveOwnership });
    const stop = nextStop(reason.reason, reason.reason === 'halted' ? 'target' : 'hardware', 0, {
      before: 'running',
      after: 'halted',
      haltedByUs: false,
    });
    recordStop(record, stop, { source, pc: pc ?? null, ...reason });
    return stop;
  }

  function recordStop(record, stop, event = {}) {
    // 新停机现场取代上一现场的清理归属证据，避免把旧断点误归给新现场。
    clearTakeoverCleanupOwnership(record);
    record.stop = stop;
    record.stopEvents = record.stopEvents ?? [];
    record.stopEvents.push({
      stopId: stop.stopId,
      reason: stop.reason,
      core: 0,
      at: stop.at,
      source: 'real',
      ...event,
    });
    while (record.stopEvents.length > DEBUG_LIMITS.maxStopEvents) record.stopEvents.shift();
    return stop;
  }

  function recordOf(params, scope) {
    const id = textOf(params?.devSessionId);
    if (id === null) {
      return { failure: debugEnvelopeError('invalid_argument', 'devSessionId 必须是非空字符串', { stage: 'validate', details: { reason: 'session-id-required' } }) };
    }
    const record = sessions.get(id) ?? closedSessions.get(id) ?? null
      ?? [...sessions.values()].find((candidate) => candidate.workspaceDevSessionId === id) ?? null;
    if (record === null) {
      return { failure: debugEnvelopeError('stale_session', `没有会话 ${id}`, { stage: 'validate', details: { reason: 'session-not-found', sessionId: id } }) };
    }
    if (record.projectKey !== scope.projectKey) {
      return { failure: debugEnvelopeError('permission_denied', '会话不属于当前项目', { stage: 'authorize', details: { reason: 'session-project-mismatch' } }) };
    }
    if (params.generation !== undefined && params.generation !== record.generation) {
      return {
        failure: debugEnvelopeError('stale_session', '代次不匹配，旧现场已失效', {
          stage: 'validate',
          details: { reason: 'generation-mismatch', expected: record.generation, received: params.generation },
        }),
      };
    }
    if (record.session.state === 'closed' && sessions.has(id)) {
      return { failure: debugEnvelopeError('stale_session', '会话已关闭', { stage: 'validate', details: { reason: 'session-closed', sessionId: id } }) };
    }
    if (sessions.has(id)) {
      const registryProblem = registryIdentityProblem(record);
      if (registryProblem !== null) {
        return {
          failure: debugEnvelopeError('stale_session', '调试通道身份/代次已变化，旧现场已失效', {
            stage: 'validate',
            details: { reason: registryProblem, sessionId: id, expectedGeneration: record.generation },
          }),
        };
      }
    }
    return { record };
  }

  function projectionOf(scope, deviceId) {
    const view = devices.deviceState({ scope, deviceId, now: now() });
    return {
      deviceId: view.deviceId,
      projectKey: view.projectKey,
      binding: view.binding,
      control: view.control,
      endpoints: view.endpoints.map((endpoint) => ({
        endpointId: endpoint.endpointId,
        kind: endpoint.kind,
        locator: endpoint.locator,
        generation: endpoint.generation,
        binding: endpoint.binding,
        present: endpoint.present,
      })),
      axes: view.axes,
      capturedAt: view.capturedAt,
    };
  }

  function observe(scope, deviceId, axis, value, extra = {}) {
    return devices.observeAxis({ scope, deviceId, axis, value, source: DEBUG_OPENOCD_SOURCE, ...extra });
  }

  /** CPU1 只报 OpenOCD 的 examination 事实；本单元不读/不 halt CPU1，也不汇总双核。 */
  function evidenceReasonForCpu1(evidence) {
    if (evidence?.cpu1Examination === 'succeeded') return 'examined-not-operated';
    if (evidence?.cpu1Examination === 'failed') return 'examination-failed';
    return 'not-examined';
  }

  function coresOf(record) {
    const core0 = record?.lastCores?.[0] ?? { core: 0, state: 'unknown', source: DEBUG_OPENOCD_SOURCE, reason: 'not-observed' };
    const core1 = record?.lastCores?.[1] ?? {
      core: 1,
      state: 'unknown',
      source: DEBUG_OPENOCD_SOURCE,
      reason: evidenceReasonForCpu1(record?.evidence),
    };
    return [{ ...core0 }, { ...core1 }];
  }

  /**
   * 有界操作日志（N1）。
   *
   * 窗口的 2s 轮询原本只能看到「设备最新一条反馈」；两个轮询之间完成的动作会永远
   * 从窗口记录里消失。这里在**会话记录内部**保留最近若干次操作的元数据（不落盘、
   * 不发命令），`devices.state.recent.debugOperations` 只读它。同一 operationId 的
   * 阶段推进合并为一条；没有操作号的旧/替代调用按 `auto:<sessionId>:<n>` 稳定区分。
   */
  function appendOperation(record, action, phase, operationId, detail = null) {
    const at = now();
    const id = textOf(operationId);
    const key = id === null ? `auto:${record.session.sessionId}:${record.operationSeq + 1}` : `op:${id}`;
    record.operationSeq = (record.operationSeq ?? 0) + 1;
    const previous = record.operationLog.length > 0 ? record.operationLog[record.operationLog.length - 1] : null;
    const explicitRestore = detail?.restoreStatus ?? detail?.restore;
    const restore = explicitRestore !== undefined && explicitRestore !== null
      ? (typeof explicitRestore === 'object' ? (explicitRestore.status ?? 'unknown') : explicitRestore)
      : (record.lastRestore ?? (record.stop ? 'unknown' : 'none'));
    const entry = {
      key,
      operationId: id,
      action,
      phase,
      observedAt: at,
      coreState: record.lastCores?.[0]?.state ?? 'unknown',
      restore,
      detail: { ...(isPlainObject(detail) ? detail : {}), observedAt: at },
    };
    if (id !== null && previous !== null && previous.key === key) {
      // 同一 operationId 的阶段推进合并为一条：原总数不变（它一直只算一次操作）。
      record.operationLog[record.operationLog.length - 1] = entry;
    } else {
      // P2：环形上限会挤掉最旧条目；`operationTotal` 记「曾经记录过的操作总数」，
      // 让只读投影能如实返回 total/truncated，而不是把截断后的 16 条当成全集。
      const retained = record.operationLog.length;
      record.operationTotal = (Number.isInteger(record.operationTotal) ? record.operationTotal : retained) + 1;
      record.operationLog.push(entry);
      while (record.operationLog.length > SHELL_OPERATION_LIMIT) {
        record.operationLog.shift();
        record.operationDropped = (Number.isInteger(record.operationDropped) ? record.operationDropped : 0) + 1;
      }
    }
    return entry;
  }

  function mark(record, action, phase, operationId = null, detail = null, operator = null) {
    record.lastAction = action;
    record.lastPhase = phase;
    record.lastOperationId = textOf(operationId) ?? record.lastOperationId ?? null;
    record.lastAt = now();
    // S11：每次操作记录真实观测时间与结构化结果；后续查询不得重新取 now 冒充新结果。
    record.lastDetail = {
      ...(isPlainObject(detail) ? detail : {}),
      observedAt: record.lastAt,
    };
    appendOperation(record, action, phase, operationId, detail);
    recordPersistentDebugOperation(record, action, phase, operationId, detail, operator);
  }

  /** Debug 控制/采集等独立操作单列写入持久会话（会话开关已由轮次自身表达，不重复记）。 */
  function recordPersistentDebugOperation(record, action, phase, operationId, detail, operator = null) {
    if (persistentStore === null || record?.persistent === null || record?.persistent === undefined) return;
    if (typeof action !== 'string' || action === '' || action.startsWith('debug.session')) return;
    if (!['succeeded', 'failed', 'cancelled', 'unknown'].includes(phase)) return;
    const explicit = textOf(operationId);
    const seq = Number.isInteger(record.persistentOperationSeq) ? record.persistentOperationSeq + 1 : 1;
    record.persistentOperationSeq = seq;
    const opId = explicit ?? `${record.session.sessionId}:${action}:${seq}`;
    try {
      persistentStore.recordOperation({
        devSessionId: record.persistent.devSessionId,
        roundId: record.persistent.roundId,
        runtimeSessionId: record.session.sessionId,
        kind: action,
        role: 'debug',
        operationId: opId,
        state: phase,
        at: record.lastAt,
        operator: debugPersistentOperator(record, operator),
        detail: {
          action,
          phase,
          sessionId: record.session.sessionId,
          ...isPlainObject(detail) ? detail : {},
        },
      });
    } catch {
      // 持久摘要记账失败不得改写 Debug 控制/采集主结果。
    }
  }

  const TERMINAL_EXPERIMENT_STATES = ['completed', 'timed_out', 'cancelled', 'failed'];

  function isTerminalExperiment(experiment) {
    return TERMINAL_EXPERIMENT_STATES.includes(experiment.state);
  }

  function historyRows() {
    const rows = [];
    for (const trace of traces.values()) {
      rows.push({
        kind: 'trace', key: trace.traceId, value: trace,
        bytes: jsonBytesOf(trace.events),
        at: trace.stoppedAt ?? trace.startedAt,
        evictable: trace.state !== 'running',
      });
    }
    for (const plan of plans.values()) {
      const active = plan.state === 'armed' || (plan.experimentId !== undefined
        && experiments.get(plan.experimentId) !== undefined && !isTerminalExperiment(experiments.get(plan.experimentId)));
      rows.push({
        kind: 'plan', key: plan.planId, value: plan,
        bytes: jsonBytesOf({ normalized: plan.normalized, missingConditions: plan.missingConditions, grant: plan.grant }),
        at: plan.cancelledAt ?? plan.staleAt ?? plan.createdAt,
        evictable: !active,
      });
    }
    for (const experiment of experiments.values()) {
      rows.push({
        kind: 'experiment', key: experiment.experimentId, value: experiment,
        bytes: jsonBytesOf({ events: experiment.events, result: experiment.result }),
        at: experiment.endedAt ?? experiment.startedAt,
        evictable: isTerminalExperiment(experiment),
      });
    }
    return rows;
  }

  function removeHistoryRow(row) {
    if (row.kind === 'trace') traces.delete(row.key);
    else if (row.kind === 'plan') plans.delete(row.key);
    else if (row.kind === 'experiment') experiments.delete(row.key);
  }

  /**
   * S10：有限历史保留。TTL 淘汰终态历史；条数与全局字节封顶只淘汰已终态条目，
   * 活动任务与在途操作不淘汰；若活动 trace 本身造成超预算，按环形语义覆盖最旧事件。
   */
  function pruneHistory() {
    const at = now();
    for (const trace of [...traces.values()]) {
      if (trace.state === 'running') continue;
      if (trace.stoppedAt !== null && at - trace.stoppedAt > DEBUG_LIMITS.traceRetentionMs) traces.delete(trace.traceId);
    }
    for (const experiment of [...experiments.values()]) {
      if (!isTerminalExperiment(experiment) || experiment.endedAt === null) continue;
      if (at - experiment.endedAt > DEBUG_LIMITS.experimentRetentionMs) experiments.delete(experiment.experimentId);
    }
    for (const plan of [...plans.values()]) {
      if (at > plan.expiresAt + DEBUG_LIMITS.planRetentionMs) {
        const active = plan.state === 'armed'
          || (plan.experimentId !== undefined && experiments.get(plan.experimentId) !== undefined
            && !isTerminalExperiment(experiments.get(plan.experimentId)));
        if (!active) plans.delete(plan.planId);
      }
    }
    const evictOldest = (rows, limit, kind) => {
      while (rows.filter((row) => row.kind === kind).length > limit) {
        const candidates = rows.filter((row) => row.kind === kind && row.evictable)
          .sort((left, right) => (left.at ?? 0) - (right.at ?? 0));
        if (candidates.length === 0) break;
        const victim = candidates[0];
        removeHistoryRow(victim);
        const index = rows.indexOf(victim);
        if (index >= 0) rows.splice(index, 1);
      }
    };
    let rows = historyRows();
    evictOldest(rows, DEBUG_LIMITS.maxRetainedTraces, 'trace');
    evictOldest(rows, DEBUG_LIMITS.maxRetainedPlans, 'plan');
    evictOldest(rows, DEBUG_LIMITS.maxRetainedExperiments, 'experiment');
    rows = historyRows();
    let total = rows.reduce((sum, row) => sum + row.bytes, 0);
    while (total > DEBUG_LIMITS.maxHistoryBytes) {
      const candidates = rows.filter((row) => row.evictable).sort((left, right) => (left.at ?? 0) - (right.at ?? 0));
      if (candidates.length > 0) {
        const victim = candidates[0];
        removeHistoryRow(victim);
        rows = historyRows();
        total = rows.reduce((sum, row) => sum + row.bytes, 0);
        continue;
      }
      const activeTrace = [...traces.values()].find((trace) => trace.state === 'running' && trace.events.length > 0);
      if (activeTrace === undefined) break;
      activeTrace.events.shift();
      activeTrace.overwritten += 1;
      rows = historyRows();
      total = rows.reduce((sum, row) => sum + row.bytes, 0);
    }
    return total;
  }

  function updateCore(record, core, state, extra = {}) {
    record.lastCores = record.lastCores ?? {};
    record.lastCores[core] = {
      core,
      state,
      source: DEBUG_OPENOCD_SOURCE,
      observedAt: now(),
      ...extra,
    };
    record.observedAt = now();
    if (core === 0) {
      observe(record.scope, record.deviceId, 'cpu', state === 'halted' || state === 'running' ? state : 'unknown', {
        ...state === 'halted' || state === 'running' ? {} : { unavailableReason: extra.reason ?? 'state-unknown' },
      });
    }
    syncDebugStateEvent(record, { cause: 'state-change' });
  }

  /** 事件总线通知失败不回滚已发生的会话/硬件状态迁移（与 SerialLogService 同口径）；返回是否真正送达。 */
  function publishEvent(type, data) {
    if (eventBus === null) return false;
    try {
      eventBus.publish(type, data);
      return true;
    } catch {
      // 通知失败不是状态迁移失败；壳会由下一次 reset/list 对账。
      return false;
    }
  }

  /**
   * 同一份链路离线判定：优先复用 F1 写入的 record.link（探针枚举/刷新证据），
   * 否则检查 OpenOCD 适配器的真实进程/链路状态（crash/link-drop 均在此归为 offline）。
   * 返回的 link 对象保持 F1 证据形状（state/reason/source/probeRef/probePresent/observedAt）。
   */
  function linkEvidenceOf(record) {
    const stored = isPlainObject(record.link) ? record.link : null;
    if (stored?.state === 'offline') {
      if (record.lastCores?.[0]?.stale !== true) {
        for (const core of [0, 1]) {
          markCoreOffline(record, core, stored.reason ?? 'link-offline', stored.observedAt ?? now());
        }
      }
      return stored;
    }
    const stats = typeof record.adapter?.stats === 'function' ? record.adapter.stats() : null;
    if (!isPlainObject(stats)) return stored;
    const processGone = stats.processes === 0;
    const linkDown = typeof stats.linkFailed === 'string' && stats.linkFailed !== '';
    if (!processGone && !linkDown && stats.failed !== true) return stored;
    const observedAt = now();
    // 优先保留适配器锁存的具体 linkFailed 证据（进程退出时 OS 也可能先关 Tcl socket）；
    // 仅有进程不在而无 link 原因时归为 tool-crashed。
    const reason = linkDown ? stats.linkFailed : (processGone ? 'tool-crashed' : 'tool-failed');
    const offline = {
      state: 'offline',
      reason,
      source: DEBUG_OPENOCD_SOURCE,
      probeRef: record.probeRef ?? null,
      probePresent: stored?.probePresent !== false,
      observedAt,
    };
    record.link = offline;
    for (const core of [0, 1]) markCoreOffline(record, core, reason, observedAt);
    return offline;
  }

  function debugEventProjectionOf(record, observation = null) {
    const current = observation ?? debugSessionObservationOf(record);
    const offline = current.link?.state === 'offline';
    const presence = current.state === 'open'
      ? (offline ? 'offline' : 'online')
      : (current.state === 'closed' ? 'offline' : 'suspended');
    return {
      id: current.sessionId,
      sessionId: current.sessionId,
      devSessionId: current.devSessionId,
      workspaceDevSessionId: record.workspaceDevSessionId ?? current.devSessionId,
      channelId: current.channelId,
      source: 'debug',
      endpointId: `debug:${current.sessionId}`,
      targetDeviceId: current.deviceRef ?? null,
      executionHostId: null,
      projectKey: current.projectKey,
      sessionType: 'debug',
      name: current.sessionId,
      project: current.projectKey ?? null,
      openedBy: record.owner?.actor === 'human' ? 'human' : 'agent',
      openedAt: current.openedAt,
      state: current.state,
      presence,
      reachability: current.link?.state ?? 'unknown',
      interfacePresence: current.link?.state ?? 'unknown',
      active: false,
      unread: false,
      kind: 'unknown',
      deviceRef: current.deviceRef ?? null,
      probeRef: current.probeRef ?? null,
      generation: current.generation,
      cpu: current.cpu,
      cpuHalted: current.cpuHalted,
      link: current.link,
      stale: current.stale,
      occupancy: current.occupancy,
      agent: current.agent,
      owner: current.owner,
      takeover: current.takeover,
    };
  }

  function debugStateSignatureOf(record, observation = null) {
    const current = observation ?? debugSessionObservationOf(record);
    return JSON.stringify({
      state: current.state,
      link: current.link?.state ?? null,
      reason: current.link?.reason ?? null,
      stale: current.stale === true,
      cpu: current.cpu?.state ?? null,
      cpuStale: current.cpu?.stale === true,
      generation: current.generation,
      takeover: current.takeover?.active === true ? current.takeover.generation : null,
      takeoverSettled: current.takeover?.settled ?? null,
      takeoverOperationsState: current.takeover?.acceptedOperations?.state ?? null,
      takeoverOperationsEvidence: current.takeover?.acceptedOperations?.evidence ?? null,
      takeoverPendingOperations: current.takeover?.acceptedOperations?.pending ?? null,
      takeoverOperationsReason: current.takeover?.acceptedOperations?.reason ?? null,
    });
  }

  /** 状态变化只在签名变化时发一帧 session.state；open/close 由各自迁移点发专用事件。 */
  function syncDebugStateEvent(record, { cause = null, observation = null } = {}) {
    if (eventBus === null) return false;
    if (record.eventHold === true) return false;
    if (!sessions.has(record.session.sessionId)) return false;
    if (record.closing === true) return false;
    const current = observation ?? debugSessionObservationOf(record);
    const signature = debugStateSignatureOf(record, current);
    if (record.lastEventSignature === signature) return false;
    const session = debugEventProjectionOf(record, current);
    const published = publishEvent('session.state', cause === null ? { session } : { session, cause });
    // 只有真正送达才推进已发签名：publishEvent 吞错后，下一轮看门狗/调用方还能重试同一待发状态，
    // 不会因签名提前前进而永久漏推。
    if (published) record.lastEventSignature = signature;
    return published;
  }

  /** 看门狗定时器只属于仍打开且已接入事件总线的会话；关闭/移除或摘掉总线时立即停止。 */
  function stopAdapterWatchdog(record) {
    if (record === null || record === undefined) return;
    if (record.watchdogTimer === null || record.watchdogTimer === undefined) return;
    clearInterval(record.watchdogTimer);
    record.watchdogTimer = null;
  }

  /**
   * 适配器看门狗：周期性读取适配器 stats() 里的真实进程/链路证据。真实崩溃或断链时，
   * linkEvidenceOf 以同一口径落 offline 并把核标 stale/unknown，syncDebugStateEvent
   * 按“待发布状态签名 vs 上次已送达签名”去重后立即发 session.state，已连窗口无需等
   * 下一次 sessions.list / sessions.reset 才看见离线。不把 record.link 已经是 offline
   * 当作已通知证据：人工 halt/resume 预检等路径可能先调 linkEvidenceOf 记录离线后直接
   * 返回，仍需由本看门狗在下一轮补发。健康时只读一次 stats()。
   */
  function checkAdapterWatchdog(record) {
    if (record.closing === true || !sessions.has(record.session.sessionId)) {
      stopAdapterWatchdog(record);
      return;
    }
    if (eventBus === null) return;
    let link;
    try {
      link = linkEvidenceOf(record);
    } catch {
      // stats() 读失败按未知处理，不把定时器异常抛给宿主；下一次 tick 或 list/reset 惰性对账重试。
      return;
    }
    if (link?.state !== 'offline') return;
    try {
      syncDebugStateEvent(record, { cause: link.reason ?? 'link-offline' });
    } catch {
      // 通知失败不是状态迁移失败；未送达时签名不会推进，下一次 tick 会重试。
    }
  }

  function startAdapterWatchdog(record) {
    if (record === null || record === undefined) return;
    if (eventBus === null) return;
    if (record.watchdogTimer !== null && record.watchdogTimer !== undefined) return;
    const timer = setInterval(() => checkAdapterWatchdog(record), DEBUG_ADAPTER_WATCHDOG_INTERVAL_MS);
    if (typeof timer?.unref === 'function') timer.unref();
    record.watchdogTimer = timer;
  }

  /**
   * ADV-002 F1：链路离线时把核状态标为 stale/unknown 并保留上次观测时间，
   * 不把旧值冒充当前读数；不修改 record.observedAt（没有新的目标观测）。
   */
  function markCoreOffline(record, core, reason, offlineObservedAt) {
    const previous = record.lastCores?.[core] ?? null;
    const observedAt = Number.isFinite(previous?.observedAt)
      ? previous.observedAt
      : (Number.isFinite(record.observedAt) ? record.observedAt : record.openedAt);
    // 连续离线刷新时 previous.state 已是 unknown，优先沿用上次保存的真实 lastKnownState。
    const lastKnownState = typeof previous?.lastKnownState === 'string' && previous.lastKnownState !== ''
      ? previous.lastKnownState
      : (typeof previous?.state === 'string' && previous.state !== '' ? previous.state : 'unknown');
    record.lastCores = record.lastCores ?? {};
    record.lastCores[core] = {
      core,
      state: 'unknown',
      source: DEBUG_OPENOCD_SOURCE,
      observedAt,
      stale: true,
      reason,
      ...(lastKnownState === 'unknown' ? {} : { lastKnownState }),
      ...(Number.isFinite(offlineObservedAt) ? { offlineObservedAt } : {}),
    };
  }

  function sessionValue(record) {
    return {
      sessionId: record.session.sessionId,
      devSessionId: record.devSessionId ?? record.session.sessionId,
      channelId: record.channelId ?? null,
      generation: record.generation,
      runId: record.runId,
      source: 'real',
      simulated: false,
      state: record.session.state,
      deviceId: record.deviceId,
      endpointId: record.endpointId,
      endpointGeneration: record.endpointGeneration,
      openedAt: record.openedAt,
      observedAt: record.observedAt,
      stop: record.stop === null ? null : { ...record.stop, cores: { ...record.stop.cores } },
      cores: coresOf(record),
      onClose: record.onClose,
      owner: { ...record.owner },
      takeover: takeoverObservationOf(record),
    };
  }

  /** trace 来源能力：serial_event 真实可用；RTT/SWO 按当前 OpenOCD/板卡/固件如实标 unknown/unsupported。 */
  function traceSourceTable(profile = DEFAULT_TARGET_PROFILE) {
    return [
      {
        source: 'serial_event',
        status: serial === null ? 'unsupported' : 'available',
        detail: 'existing serial session RX events; host monotonic clock; no device time',
      },
      {
        source: 'rtt',
        status: 'unknown',
        reason: 'OpenOCD build/firmware RTT channel not verified; no fake Host-log trace',
      },
      {
        source: 'swo',
        status: 'unsupported',
        reason: profile.arch === 'arm-cortex-m'
          ? `SWO trace for ${profile.chip.model ?? profile.profileRef} is not implemented in this unit`
          : 'ESP32-S3 Xtensa does not expose SWO in this setup',
      },
    ];
  }

  function capabilityTable({ measured = false, record = null } = {}) {
    const profile = targetProfileOfRecord(record);
    if (profile === null) {
      // 显式未知 targetProfileRef 的只读记录也不得回落 ESP32 默认能力。
      return {
        source: 'declared',
        capturedAt: now(),
        gate: DEBUG_GATE_REQUIREMENTS,
        dimensions: {
          hardware: { status: 'unverified', detail: 'unknown target profile' },
          driver: { status: 'unimplemented', detail: 'profile-unsupported' },
          device: { status: 'unverified', detail: 'profile-unsupported' },
          callable: { status: 'unsupported', reason: 'profile-unsupported' },
        },
        cores: [],
        traceSources: [],
        profileError: {
          reason: 'profile-unsupported',
          targetProfileRef: record?.targetProfileRef ?? null,
        },
      };
    }
    const callable = active ? 'available' : 'unsupported';
    const gateReason = gateProblem ?? (enabled ? 'enabled=false' : 'debug-disabled');
    const core0Actions = {
      capture: active ? 'host_authorized' : 'unsupported',
      read: active ? (record?.lastCores?.[0]?.state === 'halted' ? 'host_authorized' : 'requires_halt') : 'unsupported',
      registers: active ? 'requires_halt' : 'unsupported',
      memory: active ? 'requires_halt' : 'unsupported',
      halt: active ? 'host_authorized' : 'unsupported',
      resume: active ? 'host_authorized' : 'unsupported',
      reset: active ? 'host_authorized' : 'unsupported',
      step: active ? 'host_authorized' : 'unsupported',
      breakpoint: active ? 'host_authorized' : 'unsupported',
      watchpoint: active ? 'host_authorized' : 'unsupported',
    };
    return {
      source: measured ? 'measured' : 'declared',
      capturedAt: now(),
      gate: DEBUG_GATE_REQUIREMENTS,
      dimensions: {
        hardware: {
          status: 'declared',
          detail: profile.arch === 'arm-cortex-m'
            ? `${profile.chip.model ?? profile.profileRef} CPU0 via OpenOCD; no dual-core claim`
            : 'ESP32-S3 CPU0 via OpenOCD; no dual-core claim',
        },
        driver: { status: 'implemented', detail: 'OpenOCD adapter; capture/live-read/state/reset/step/breakpoint/watchpoint implemented; software breakpoints rejected' },
        device: { status: measured ? 'observed' : 'unverified', detail: measured ? 'this session' : 'open a session to measure' },
        callable: { status: callable, reason: active ? null : gateReason },
      },
      cores: [
        {
          core: 0,
          status: active ? 'available' : 'unsupported',
          reason: active ? null : gateReason,
          actions: core0Actions,
          readRanges: profile.memoryRegions.map((range) => ({ ...range, start: `0x${range.start.toString(16)}`, end: `0x${range.end.toString(16)}` })),
          breakpointSlots: {
            used: record?.breakpoints?.size ?? 0,
            total: 'unknown',
            observedAccepted: 6,
            note: profile.arch === 'arm-cortex-m'
              ? 'hardware breakpoints only; software breakpoints are rejected'
              : 'hardware IVA breakpoints only; software breakpoints are rejected',
          },
          watchpointSlots: {
            used: record?.watchpoints?.size ?? 0,
            total: 'unknown',
            observedAccepted: 2,
            note: profile.arch === 'arm-cortex-m'
              ? 'hardware watchpoints only; software watchpoints are rejected'
              : 'observed 2 hardware watchpoints accepted on S3; a third failed',
          },
          faultRegisters: [...profile.registerSchema.faultRegisters],
          faultSnapshot: faultSnapshotCapabilityForProfile(profile, record?.evidence?.toolVersion ?? null),
          resetTypes: ['halt', 'run', 'init'],
          sampling: 'push events only; no polling/halt-resume sampling',
        },
        {
          core: 1,
          status: 'unknown',
          reason: profile.arch === 'arm-cortex-m'
            ? 'single Cortex-M core target; no CPU1 claim'
            : (record?.evidence?.cpu1Examination === 'succeeded'
              ? 'examined by OpenOCD, but this unit does not operate CPU1 or claim dual-core'
              : 'not examined (first-pass evidence only proves CPU0)'),
          actions: {},
        },
      ],
      traceSources: traceSourceTable(profile),
      // S12：与 tools/list 同一份嵌套参数形状（完整枚举/上下限/必填在 /mcp schema）。
      parameters: {
        items: {
          required: ['kind'],
          properties: {
            kind: { enum: ['registers', 'memory', 'stack', 'fault', 'variable', 'tasks'] },
            core: { type: 'integer', enum: [0, 1] },
            names: { type: 'array', minItems: 1, maxItems: 16, items: 'string' },
            address: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
            length: { type: 'integer', minimum: 1, maximum: 256 },
            depth: { type: 'integer', minimum: 1, maximum: 16 },
            name: { type: 'string' },
            frame: { type: 'integer', minimum: 0, maximum: 16 },
          },
        },
        include: {
          required: ['kind'],
          properties: {
            kind: { enum: ['registers', 'memory', 'stack', 'fault', 'variable', 'tasks'] },
            core: { type: 'integer', enum: [0, 1] },
            names: { type: 'array', minItems: 1, maxItems: 16, items: 'string' },
            address: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
            length: { type: 'integer', minimum: 1, maximum: 256 },
            depth: { type: 'integer', minimum: 1, maximum: 16 },
            name: { type: 'string' },
            frame: { type: 'integer', minimum: 0, maximum: 16 },
          },
          maxItems: 24,
        },
        filter: { required: ['contains'], properties: { contains: { type: 'string', minLength: 1, maxLength: 128 } } },
        trigger: {
          required: ['source', 'streamRef', 'contains'],
          properties: {
            source: { enum: ['serial_event'] },
            streamRef: { type: 'string', minLength: 1 },
            contains: { type: 'string', minLength: 1, maxLength: 128 },
            gapThresholdMs: { type: 'integer', minimum: 1, maximum: 600000 },
          },
        },
        collect: { minItems: 1, maxItems: 24, itemRequired: ['kind'], itemKind: ['event_interval_ms', 'capture', 'snapshot'] },
        compare: {
          required: ['metric', 'op', 'threshold'],
          properties: {
            metric: { enum: ['event_interval_ms'] },
            op: { enum: ['gt', 'gte', 'lt', 'lte', 'eq'] },
            threshold: { type: 'number' },
          },
        },
        // 逐 action 的完整定义与五工具 tools/list oneOf、后端校验同源（单一事实来源）。
        ...DEBUG_FIVE_TOOL_ACTIONS,
        bounds: {
          maxEvents: { minimum: 4, maximum: 4096 },
          durationMs: { minimum: 1000, maximum: 600000 },
          after: { minimum: 0 },
          limit: { minimum: 1, maximum: 512 },
          repeat: { minimum: 1, maximum: 100 },
          timeoutMs: { minimum: 1000, maximum: 600000 },
          maxPauseMs: { minimum: 50, maximum: 5000 },
          maxItems: { minimum: 1, maximum: 32 },
          maxBytes: { minimum: 4, maximum: 4096 },
        },
        probeEnumerationStates: DEBUG_PROBE_ENUMERATION_STATES,
      },
      symbols: {
        elf: record?.elf === null || record?.elf === undefined
          ? 'not-loaded'
          : { ref: record.elf.ref, sha256: record.elf.sha256, match: record.elf.match },
        variables: record?.elf === null || record?.elf === undefined ? 'requires-elfRef' : 'elf-symbol-unverified',
        tasks: 'pxCurrentTCB-pointer-only',
        stack: 'raw-words',
      },
      experiment: {
        plan: 'available',
        runtime: { event_interval_ms: 'available', capture: 'unsupported' },
        reason: 'serial_event event-interval runtime available; capture collect unsupported',
      },
      authorization: {
        scheme: 'project token + host action authorization',
        requiredFor: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect-live', 'trace', 'experiment'],
      },
    };
  }

  /* ───────────────────────── debug_session ───────────────────────── */

  /**
   * 探针枚举结果归一：默认枚举器返回 `{matched, authorized, unauthorized, unrecognized, errors}`；
   * 测试/旧注入枚举器返回数组时视为已授权探针（matched=authorized）。
   */
  function enumerationParts(result) {
    if (Array.isArray(result)) {
      return { matched: result, authorized: result, unauthorized: [], unrecognized: 0, errors: [] };
    }
    if (isPlainObject(result)) {
      const authorized = Array.isArray(result.authorized)
        ? result.authorized
        : (Array.isArray(result.probes) ? result.probes : []);
      const matched = Array.isArray(result.matched) ? result.matched : authorized;
      const authorizedRefs = new Set(authorized.map((entry) => textOf(entry?.probeRef)).filter((value) => value !== null));
      const unauthorized = Array.isArray(result.unauthorized)
        ? result.unauthorized
        : matched.filter((entry) => !authorizedRefs.has(textOf(entry?.probeRef)));
      const errors = Array.isArray(result.errors) ? result.errors.filter((entry) => isPlainObject(entry)) : [];
      return {
        matched,
        authorized,
        unauthorized,
        unrecognized: Number.isInteger(result.unrecognized) ? result.unrecognized : 0,
        errors,
      };
    }
    return { matched: [], authorized: [], unauthorized: [], unrecognized: 0, errors: [] };
  }

  /**
   * ADV-001：未确认归属候选的错误只暴露 code/reason/计数；仅当错误候选能经可信 PnP
   * 父节点 MAC 关联到当前项目已授权目标时才保留 path/interfaceInstanceId 等定位明细。
   * 歧义候选（probe-ambiguous）归属未确认，一律脱敏。
   */
  function probeErrorSummaryOf(entry) {
    const details = isPlainObject(entry?.details) ? entry.details : null;
    const summary = {
      code: textOf(entry?.code) ?? 'probe-error',
      reason: textOf(entry?.reason) ?? 'unknown',
    };
    const timeoutMs = Number.isInteger(entry?.timeoutMs)
      ? entry.timeoutMs
      : (Number.isInteger(details?.timeoutMs) ? details.timeoutMs : null);
    const maxTimeoutMs = Number.isInteger(entry?.maxTimeoutMs)
      ? entry.maxTimeoutMs
      : (Number.isInteger(details?.maxTimeoutMs) ? details.maxTimeoutMs : null);
    const source = typeof entry?.source === 'string'
      ? entry.source
      : (typeof details?.source === 'string' ? details.source : null);
    if (timeoutMs !== null) summary.timeoutMs = timeoutMs;
    if (maxTimeoutMs !== null) summary.maxTimeoutMs = maxTimeoutMs;
    if (source !== null) summary.source = source;
    const stage = textOf(entry?.stage) ?? textOf(details?.stage);
    if (stage !== null) summary.stage = stage;
    const stageDescription = textOf(entry?.stageDescription) ?? textOf(details?.stageDescription);
    if (stageDescription !== null) summary.stageDescription = stageDescription;
    const retryable = typeof entry?.retryable === 'boolean'
      ? entry.retryable
      : (typeof details?.retryable === 'boolean' ? details.retryable : null);
    if (retryable !== null) summary.retryable = retryable;
    return summary;
  }

  /** #26 统一授权门：仅当前项目对指定稳定 MAC 的 connect 动作已授权时，才可携带身份定位明细。 */
  function macAuthorizedForConnect(ctx, mac) {
    const normalized = typeof mac === 'string' && MAC_PATTERN.test(mac) ? mac.toUpperCase() : null;
    if (ctx === null || typeof ctx !== 'object' || normalized === null) return false;
    return authorizeHostAction(ctx, {
      action: 'connect', impacts: ['control'], deviceId: `esp32s3:${normalized}`, aliases: ['open'],
    }).ok === true;
  }

  function probeErrorLocatorAllowed(ctx, entry) {
    if (textOf(entry?.code) === 'probe-ambiguous') return false;
    if (ctx === null || typeof ctx !== 'object') return false;
    const macs = Array.isArray(entry?.identityMacs) ? entry.identityMacs : [];
    return macs.some((value) => macAuthorizedForConnect(ctx, textOf(value)?.toUpperCase() ?? null));
  }

  function visibleProbeErrorsOf(ctx, errors) {
    return errors.map((entry) => {
      const summary = probeErrorSummaryOf(entry);
      if (!probeErrorLocatorAllowed(ctx, entry)) return summary;
      const message = textOf(entry?.message);
      const path = textOf(entry?.path);
      const interfaceInstanceId = typeof entry?.interfaceInstanceId === 'string' ? entry.interfaceInstanceId : null;
      return {
        ...summary,
        ...(message === null ? {} : { message }),
        ...(path === null ? {} : { path }),
        ...(interfaceInstanceId === null ? {} : { interfaceInstanceId }),
      };
    });
  }

  /** 系统只读枚举：serialport.list() 不打开端口、不启动 OpenOCD；默认关闭时不 import 原生模块。 */
  async function listSystemSerialPorts() {
    if (typeof listSerialPorts === 'function') return listSerialPorts();
    const { SerialPort } = await import('serialport');
    return SerialPort.list();
  }

  function cmsisProbeView(probe, serial) {
    return {
      ...probe,
      kind: 'winusb',
      serial: probe.serial ?? serial,
      serialNumber: probe.serialNumber ?? serial,
      present: true,
      recognized: true,
    };
  }

  async function enumerateCmsisProbesDefault(authorizedCtx, { signal = null, timeoutMs = cmsisEnumerationBudgetMs } = {}) {
    const providerConfigured = cmsisProviderConfigured;
    const failure = (reason, message, details = {}) => ({
      matched: [],
      authorized: [],
      unauthorized: [],
      unrecognized: 0,
      errors: [{
        code: 'probe/enumeration-failed',
        reason,
        message,
        path: null,
        probeRef: null,
        details: { ...details, reason },
      }],
      failed: true,
      providerConfigured,
    });
    if (signal?.aborted === true) {
      return failure('winusb-enumeration-aborted', 'CMSIS-DAP v2 枚举已取消');
    }
    // 独立 AbortController：外部取消或本来源超时都会取消底层 provider/runner，
    // 且与 ESP32 枚举互不共享 signal。
    const providerController = new AbortController();
    const onExternalAbort = () => {
      if (!providerController.signal.aborted) providerController.abort();
    };
    if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
      if (signal.aborted === true) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const enumPromise = (async () => {
      try {
        return await enumerateCmsisDapV2Probes({
          ...(resolvedCmsisProvider === null ? {} : { provider: resolvedCmsisProvider }),
          signal: providerController.signal,
        });
      } catch (error) {
        const reason = typeof error?.reason === 'string' && error.reason !== ''
          ? error.reason
          : 'winusb-enumeration-failed';
        const code = typeof error?.code === 'string' && error.code !== ''
          ? error.code
          : 'probe/enumeration-failed';
        return {
          ok: false,
          failed: true,
          unrecognized: 0,
          errors: [{
            code,
            reason,
            message: typeof error?.message === 'string' ? error.message : String(error),
            path: null,
            probeRef: null,
            details: {
              ...(isPlainObject(error?.details) ? error.details : {}),
              reason,
            },
          }],
        };
      }
    })();
    let timer = null;
    let externalAbortListener = null;
    const abortPromise = new Promise((resolve) => {
      if (signal === null || signal === undefined || typeof signal.addEventListener !== 'function') return;
      externalAbortListener = () => {
        if (!providerController.signal.aborted) providerController.abort();
        resolve(failure('winusb-enumeration-aborted', 'CMSIS-DAP v2 枚举已取消'));
      };
      if (signal.aborted === true) externalAbortListener();
      else signal.addEventListener('abort', externalAbortListener, { once: true });
    });
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        if (!providerController.signal.aborted) providerController.abort();
        resolve(failure(
          'winusb-enumeration-timeout',
          `CMSIS-DAP v2 枚举超时（${timeoutMs}ms）`,
          { timeoutMs },
        ));
      }, timeoutMs);
      timer.unref?.();
    });
    let result;
    try {
      result = await Promise.race([enumPromise, abortPromise, timeoutPromise]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (signal !== null && signal !== undefined && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onExternalAbort);
        if (externalAbortListener !== null) signal.removeEventListener('abort', externalAbortListener);
      }
    }
    if (result?.ok !== true) {
      return {
        matched: [],
        authorized: [],
        unauthorized: [],
        unrecognized: result?.unrecognized ?? 0,
        errors: Array.isArray(result?.errors) ? result.errors : [],
        failed: result?.failed === true,
        providerConfigured,
      };
    }
    const matched = [];
    const authorized = [];
    const unauthorized = [];
    for (const descriptor of Array.isArray(result.probes) ? result.probes : []) {
      if (!isPlainObject(descriptor)) continue;
      const serial = textOf(descriptor.serial)?.toUpperCase() ?? null;
      if (serial === null) continue;
      const probe = cmsisProbeView(descriptor, serial);
      matched.push(probe);
      const allowed = authorizeHostAction(authorizedCtx, {
        action: 'connect', impacts: ['control'], deviceId: `${TARGET_PROFILE_STM32U5A5}:${serial}`, aliases: ['open'],
      }).ok === true;
      (allowed ? authorized : unauthorized).push(probe);
    }
    return {
      matched,
      authorized,
      unauthorized,
      unrecognized: result.unrecognized ?? 0,
      errors: Array.isArray(result.errors) ? result.errors : [],
      failed: result.failed === true,
      providerConfigured,
    };
  }

  async function enumerateEspProbesDefault(authorizedCtx) {
    try {
      const ports = await listSystemSerialPorts();
      const authorize = (mac) => authorizeHostAction(authorizedCtx, {
        action: 'connect', impacts: ['control'], deviceId: `esp32s3:${mac}`, aliases: ['open'],
      }).ok === true;
      if (platform === 'win32') {
        const plan = await resolveWindowsProbePlan({
          ports,
          queryPnp: typeof pnpQuery === 'function' ? pnpQuery : queryWindowsPnp,
          queryTimeoutMs: resolvedPnpQueryTimeoutMs,
          env,
        });
        const authorized = [];
        const unauthorized = [];
        const registry = createProbeRegistry();
        const byRef = new Map();
        for (const entry of plan.resolved) {
          const port = entry.port;
          const composite = entry.composite;
          const probe = {
            probeRef: `usb-serial:${port.path}`,
            id: PROBE_PROFILE.id,
            transport: PROBE_PROFILE.transport,
            protocol: PROBE_PROFILE.protocol,
            capabilities: PROBE_PROFILE.capabilities,
            kind: 'usb-serial-function',
            locator: port.path,
            vendorId: port.vendorId ?? null,
            productId: port.productId ?? null,
            serialNumber: composite === null ? (port.serialNumber ?? null) : entry.mac,
            recognized: true,
            identitySource: entry.identitySource,
            ...(composite === null ? {} : {
              mac: entry.mac,
              pnpId: textOf(port.pnpId),
              parentPnpId: composite.parentInstanceId,
              serialInterfaceId: composite.serialInterfaceId,
              jtagInterfaceId: composite.jtagInterfaceId,
              containerId: composite.containerId,
              parentContainerId: composite.parentContainerId ?? null,
              parentHubPnpId: composite.parentHubPnpId ?? null,
              interfaceSerialNumber: port.serialNumber ?? null,
            }),
          };
          const descriptor = discoveryProbeDescriptorOf(probe);
          if (!descriptor.ok) {
            throw new Error(`Windows PnP 解析结果不符合 ${PROBE_PROFILE.id} 探针契约: ${descriptor.message}`);
          }
          registry.register(descriptor.value);
          byRef.set(descriptor.value.probeRef, { probe, mac: entry.mac });
        }
        const matched = registry.list().map((descriptor) => byRef.get(descriptor.probeRef).probe);
        for (const descriptor of registry.list()) {
          const kept = byRef.get(descriptor.probeRef);
          (authorize(kept.mac) ? authorized : unauthorized).push(kept.probe);
        }
        return {
          matched,
          authorized,
          unauthorized,
          unrecognized: plan.unrecognized,
          errors: plan.errors,
          ...(plan.failed ? { failed: true } : {}),
        };
      }
      const candidates = (Array.isArray(ports) ? ports : []).filter(port => String(port.vendorId).toUpperCase() === PROBE_PROFILE.vendorId
        && String(port.productId) === PROBE_PROFILE.productId && textOf(port.path) !== null);
      const toProbe = (port) => ({
        probeRef: `usb-serial:${port.path}`,
        id: PROBE_PROFILE.id,
        transport: PROBE_PROFILE.transport,
        protocol: PROBE_PROFILE.protocol,
        capabilities: PROBE_PROFILE.capabilities,
        kind: 'usb-serial-function',
        locator: port.path,
        vendorId: port.vendorId ?? null,
        productId: port.productId ?? null,
        serialNumber: port.serialNumber ?? null,
        recognized: true,
        identitySource: 'usb-serial-number',
      });
      const registry = createProbeRegistry();
      const byRef = new Map();
      const conflicted = new Set();
      const pathCounts = new Map();
      for (const port of candidates) {
        const path = textOf(port.path);
        pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
      }
      const normalizedCandidates = [];
      for (const port of candidates) {
        const mac = textOf(port.serialNumber)?.toUpperCase();
        if (!mac || !MAC_PATTERN.test(mac)) continue;
        const probe = toProbe(port);
        const descriptor = discoveryProbeDescriptorOf(probe);
        if (!descriptor.ok) continue;
        normalizedCandidates.push({ probe, mac, descriptor: descriptor.value });
      }
      const refCounts = new Map();
      const physicalCounts = new Map();
      for (const { descriptor } of normalizedCandidates) {
        refCounts.set(descriptor.probeRef, (refCounts.get(descriptor.probeRef) ?? 0) + 1);
        physicalCounts.set(descriptor.physicalId, (physicalCounts.get(descriptor.physicalId) ?? 0) + 1);
      }
      for (const { probe, mac, descriptor } of normalizedCandidates) {
        try {
          registry.register(descriptor);
          byRef.set(descriptor.probeRef, { probe, mac });
        } catch (error) {
          if (error?.code === 'probe/duplicate') {
            conflicted.add(error.details?.probeRef);
            conflicted.add(error.details?.existingProbeRef);
          }
        }
      }
      const authorized = [];
      const unauthorized = [];
      const usableDescriptor = (descriptor) => {
        const kept = byRef.get(descriptor.probeRef);
        if (kept === undefined) return false;
        return !conflicted.has(descriptor.probeRef)
          && (refCounts.get(descriptor.probeRef) ?? 0) === 1
          && (physicalCounts.get(descriptor.physicalId) ?? 0) === 1
          && (pathCounts.get(textOf(kept.probe.locator)) ?? 0) === 1;
      };
      const matchedProbes = registry.list()
        .filter(usableDescriptor)
        .map((descriptor) => byRef.get(descriptor.probeRef).probe);
      for (const descriptor of registry.list()) {
        if (!usableDescriptor(descriptor)) continue;
        const kept = byRef.get(descriptor.probeRef);
        (authorize(kept.mac) ? authorized : unauthorized).push(kept.probe);
      }
      return {
        matched: matchedProbes,
        authorized,
        unauthorized,
        unrecognized: candidates.length - matchedProbes.length,
      };
    } catch {
      return { matched: [], authorized: [], unauthorized: [], unrecognized: 0, failed: true };
    }
  }

  async function defaultEnumerateProbes({ scope, ctx: authCtx }) {
    if (!active) return { matched: [], authorized: [], unauthorized: [], unrecognized: 0 };
    // 默认枚举入口必须拿到已认证请求上下文；绝不静默降级为猜测的 scope。
    const authorizedCtx = authCtx;
    if (authorizedCtx === null || typeof authorizedCtx !== 'object') {
      return { matched: [], authorized: [], unauthorized: [], unrecognized: 0, failed: true };
    }
    // Windows 专属配置错误仅在 win32 分支中拦截，避免影响非 Windows 正常枚举/连接。
    if (platform === 'win32' && resolvedPnpQueryTimeoutMs?.configProblem !== undefined) {
      return {
        matched: [],
        authorized: [],
        unauthorized: [],
        unrecognized: 0,
        failed: true,
        errors: [resolvedPnpQueryTimeoutMs.configProblem],
      };
    }
    // CMSIS-DAP v2 与 ESP32-S3 枚举并发且失败/超时隔离：慢 provider 不得阻塞另一类枚举。
    const controller = new AbortController();
    const parentSignal = authorizedCtx?.signal ?? null;
    const abortForCancellation = () => {
      if (!controller.signal.aborted) controller.abort();
    };
    const onParentAbort = () => abortForCancellation();
    if (parentSignal?.aborted === true) abortForCancellation();
    else parentSignal?.addEventListener?.('abort', onParentAbort, { once: true });
    let cancelTimer = null;
    if (typeof authorizedCtx?.cancelRequested === 'function') {
      if (authorizedCtx.cancelRequested() === true) abortForCancellation();
      else {
        cancelTimer = setInterval(() => {
          if (authorizedCtx.cancelRequested?.() === true) abortForCancellation();
        }, 20);
        cancelTimer.unref?.();
      }
    }
    let cmsis;
    let esp;
    try {
      [cmsis, esp] = await Promise.all([
        enumerateCmsisProbesDefault(authorizedCtx, {
          signal: controller.signal,
          timeoutMs: cmsisEnumerationBudgetMs,
        }),
        enumerateEspProbesDefault(authorizedCtx),
      ]);
    } finally {
      if (cancelTimer !== null) clearInterval(cancelTimer);
      if (typeof parentSignal?.removeEventListener === 'function') {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
    const cmsisErrors = cmsis.providerConfigured === false && (esp.matched?.length > 0 || (esp.errors?.length ?? 0) > 0)
      ? []
      : (cmsis.errors ?? []);
    const errors = [...cmsisErrors, ...(esp.errors ?? [])];
    const matchedCount = (esp.matched?.length ?? 0) + (cmsis.matched?.length ?? 0);
    // 已启用的枚举来源失败且另一类也未发现任何探针时才整体标记 failed；
    // 若另一类已枚举到探针，仍返回探针并保留 errors，避免阻塞发现缓存。
    const cmsisFailed = cmsis.failed === true && cmsis.providerConfigured !== false;
    const anyFailed = (esp.failed === true || cmsisFailed) && matchedCount === 0;
    return {
      matched: [...esp.matched, ...cmsis.matched],
      authorized: [...esp.authorized, ...cmsis.authorized],
      unauthorized: [...esp.unauthorized, ...cmsis.unauthorized],
      unrecognized: (esp.unrecognized ?? 0) + (cmsis.unrecognized ?? 0),
      ...(errors.length === 0 ? {} : { errors }),
      ...(anyFailed ? { failed: true } : {}),
      ...(cmsis.providerConfigured ? {} : { cmsisProviderConfigured: false }),
    };
  }

  /** 已知 ESP32-S3 目标会话当前离线/深睡：用串口会话状态把「目标离线」与「无探针」分开。 */
  function offlineTargetOf(scope) {
    if (serial === null || typeof serial.listSessions !== 'function') return null;
    let list = [];
    try { list = serial.listSessions({ scope }) ?? []; } catch { return null; }
    const matches = (Array.isArray(list) ? list : []).filter((entry) => {
      if (entry === null || typeof entry !== 'object') return false;
      if (entry.sessionType !== undefined && entry.sessionType !== 'serial') return false;
      const identity = `${entry.stableId ?? ''} ${entry.path ?? ''}`;
      if (!new RegExp(PROBE_PROFILE.vendorId, 'i').test(identity) || !identity.includes(PROBE_PROFILE.productId)) return false;
      return entry.presence === 'offline' || entry.state === 'error';
    });
    if (matches.length === 0) return null;
    const target = matches[0];
    return {
      sessionId: typeof target.id === 'string' ? target.id : null,
      stableId: typeof target.stableId === 'string' ? target.stableId : null,
      path: typeof target.path === 'string' ? target.path : null,
      state: typeof target.state === 'string' ? target.state : null,
      presence: typeof target.presence === 'string' ? target.presence : null,
      lastSeen: Number.isFinite(target.lastSeen) ? target.lastSeen : null,
      offlineSince: Number.isFinite(target.offlineSince) ? target.offlineSince : null,
      reconnectAttempt: Number.isInteger(target.reconnectAttempt) ? target.reconnectAttempt : null,
      sleepSuspected: target.state === 'open' && target.presence === 'offline',
    };
  }

  /**
   * ADV-002：由已归一化的系统枚举结果判定探针在场/离线事实。
   * 只认成功执行的枚举：枚举失败或存在未确认身份/歧义等错误时不冒充离线；
   * PnP 明确报告 `interface-not-present` 视为设备已拔下，但仍保留原枚举错误供审计/脱敏。
   */
  function probePresenceOfParts(parts, {
    probeRef = null,
    mac = null,
    failed = false,
    errors = [],
    scope = null,
    ctx = null,
    profile = DEFAULT_TARGET_PROFILE,
  } = {}) {
    const normalizedRef = canonicalProbeRefOf(probeRef);
    const serialKind = (profile?.chip?.deviceRefIdKind ?? 'mac') === 'serial';
    const normalizedMac = typeof mac === 'string'
      ? (serialKind ? textOf(mac)?.toUpperCase() ?? null : (MAC_PATTERN.test(mac) ? mac.toUpperCase() : null))
      : null;
    const usable = parts.matched.filter((entry) => isPlainObject(entry));
    const byRef = normalizedRef === null
      ? []
      : usable.filter((entry) => canonicalProbeRefOf(entry.probeRef) === normalizedRef);
    const byMac = normalizedMac === null
      ? []
      : usable.filter((entry) => probeMacOf(entry, profile)?.toUpperCase() === normalizedMac);
    // 身份比对优先认稳定 MAC：同端口同 probeRef 但出现不同 MAC 时，旧会话/旧目标不能把
    // 新板当自己；ported alias 仍可凭 MAC 找到原目标。
    let candidates = usable;
    let identityChanged = false;
    let observedMac = null;
    if (normalizedMac !== null) {
      if (byMac.length > 0) {
        candidates = byMac;
      } else {
        candidates = byRef;
        const refMac = byRef.map((entry) => probeMacOf(entry, profile)).find((value) => value !== null) ?? null;
        if (refMac !== null && refMac.toUpperCase() !== normalizedMac) {
          identityChanged = true;
          observedMac = refMac;
        }
      }
    } else {
      candidates = byRef;
    }
    const present = candidates.some((entry) => entry.present !== false);
    const pnpAbsent = !failed && !identityChanged && candidates.length === 0 && errors.length > 0 && errors.every((entry) =>
      textOf(entry?.code) === 'probe-interface-missing' && textOf(entry?.reason) === 'interface-not-present');
    const absent = !failed && !identityChanged && candidates.length === 0 && errors.length === 0;
    const offline = !failed && (identityChanged || (candidates.length > 0 && !present) || absent || pnpAbsent);
    const reason = offline
      ? (identityChanged
        ? 'identity-changed'
        : (pnpAbsent || (candidates.length > 0 && !present) ? 'device-unplugged' : 'probe-missing'))
      : null;
    const identityDetailsAuthorized = identityChanged && observedMac !== null
      && macAuthorizedForConnect(ctx, observedMac);
    const observedAt = now();
    return {
      offline,
      reason,
      pnpAbsent,
      identityChanged,
      identityDetailsAuthorized,
      ...(identityDetailsAuthorized ? { observedMac } : {}),
      probePresent: offline ? false : present,
      probeRef: normalizedRef ?? textOf(probeRef),
      mac: normalizedMac,
      errors,
      observedAt,
      enumeration: {
        executed: true,
        matched: parts.matched.length,
        authorized: parts.authorized.length,
        unauthorized: parts.unauthorized.length,
        unrecognized: parts.unrecognized,
        errors: errors.length,
        ...(failed ? { failed: true } : {}),
      },
      target: offline && scope !== null ? offlineTargetOf(scope) : null,
    };
  }

  /** 只读探针在场证据（系统枚举/PnP present）：不启动 OpenOCD、不打开串口、不改锁。 */
  async function probePresenceEvidence(ctx, scope, { probeRef = null, mac = null } = {}) {
    if (!active) {
      return {
        offline: false, reason: 'debug-disabled', pnpAbsent: false, probePresent: null,
        identityChanged: false, identityDetailsAuthorized: false,
        probeRef: textOf(probeRef), mac: typeof mac === 'string' ? mac.toUpperCase() : null,
        observedAt: now(), enumeration: { executed: false, state: 'debug-disabled', errors: 0 }, target: null,
      };
    }
    const enumerator = typeof enumerateProbes === 'function' ? enumerateProbes : defaultEnumerateProbes;
    let result = null;
    let threw = false;
    try {
      result = await enumerator({ scope, ctx, now });
    } catch {
      threw = true;
      result = null;
    }
    const parts = enumerationParts(result);
    const errors = visibleProbeErrorsOf(ctx, parts.errors);
    const failed = threw || result === null || result === undefined
      || (isPlainObject(result) && result.failed === true);
    return probePresenceOfParts(parts, { probeRef, mac, failed, errors, scope, ctx });
  }

  /** 仅已授权身份变化才向公共详情输出 identityChanged/observedMac，未授权候选只留 reason/计数。 */
  function identityDetailsOf(presence) {
    if (presence?.identityChanged !== true || presence?.identityDetailsAuthorized !== true) return {};
    const observedMac = textOf(presence.observedMac);
    return {
      identityChanged: true,
      ...(observedMac === null ? {} : { observedMac }),
    };
  }

  /** 离线拒绝/占用拒绝共用的结构化探针离线事实（不回显未授权候选定位器）。 */
  function offlineFactsOf(presence) {
    const probeStatus = {
      state: 'offline',
      present: false,
      reason: presence.reason,
      source: 'system-enumeration',
      enumerated: presence.enumeration?.matched ?? 0,
      authorized: presence.enumeration?.authorized ?? 0,
      errors: presence.enumeration?.errors ?? 0,
      observedAt: presence.observedAt,
    };
    const identity = identityDetailsOf(presence);
    const errors = Array.isArray(presence.errors) && presence.errors.length > 0
      ? presence.errors.map((entry) => ({ ...entry }))
      : null;
    return {
      offline: true,
      deviceOffline: true,
      offlineReason: presence.reason,
      probePresent: false,
      probeStatus,
      probe: { state: 'offline', present: false, reason: presence.reason, source: 'system-enumeration' },
      enumeration: presence.enumeration,
      enumerated: presence.enumeration?.matched ?? 0,
      ...(errors === null ? {} : { enumerationErrors: errors }),
      ...identity,
      link: {
        state: 'offline',
        reason: presence.reason,
        source: 'system-enumeration',
        observedAt: presence.observedAt,
        ...identity,
      },
      ...(presence.target === null || presence.target === undefined ? {} : { target: presence.target }),
    };
  }

  /** F2：open 预检的明确离线拒绝；未提交驱动、无副作用、不占用/不夺锁。 */
  function offlineProbeFailure(presence) {
    const cleanup = preSubmitCleanupSummary();
    const facts = offlineFactsOf(presence);
    return debugEnvelopeError('disconnected', `目标探针当前离线（${presence.reason}），拒绝连接`, {
      stage: 'preflight',
      executed: false,
      retryable: true,
      outcome: 'not-executed',
      driverSubmitted: false,
      cleanup,
      details: {
        reason: presence.reason,
        ...facts,
        ...(presence.pnpAbsent === true || presence.probeRef === null || presence.probeRef === undefined
          ? {}
          : { probeRef: presence.probeRef }),
        driverSubmitted: false,
        receiptOutcome: 'not-executed',
        cleanup,
      },
      next: 'reconnect or re-enumerate the probe/target, then retry debug_session open explicitly',
    });
  }

  /** 既有互斥/占用拒绝保持原 code/reason/reference，仅在离线时补充离线事实与 probe 状态。 */
  async function enrichBusyWithOffline(failure, { ctx, params, scope, target }) {
    if (failure?.ok !== false || failure?.error?.code !== 'busy') return failure;
    const presence = await probePresenceEvidence(ctx, scope, {
      probeRef: textOf(params?.probeRef),
      mac: target?.mac ?? null,
    });
    if (presence.offline !== true) return failure;
    if (presence.identityChanged !== true) {
      invalidateProbeSelectionForAbsence(ctx, scope, { mac: target?.mac ?? null, probeRef: textOf(params?.probeRef) });
    }
    return {
      ...failure,
      error: {
        ...failure.error,
        details: {
          ...(isPlainObject(failure.error.details) ? failure.error.details : {}),
          ...offlineFactsOf(presence),
        },
      },
    };
  }

  async function actionProbes(ctx, params, scope) {
    const unknown = unknownKeyProblem(params, []);
    if (unknown !== null) return debugEnvelopeError('invalid_argument', `未知参数 ${unknown}`, { stage: 'validate', details: { reason: 'unknown-argument', argument: unknown } });
    // 在挂起枚举之前记录发起请求的那次客户端注册：只比对可复用的 clientId 会把轮换后
    // 重新注册复用的 ID 误认作同一调用方，导致旧请求回填或覆盖新选择。
    const discoveryEpoch = typeof ctx?.discoveryEpoch === 'string' ? ctx.discoveryEpoch : null;
    const base = {
      source: 'system-enumeration',
      touchedHardware: false,
      startedOpenOcd: false,
      openedSerial: false,
      capturedAt: now(),
      enabled: active,
      gate: active ? 'enabled' : (gateProblem ?? 'enabled=false'),
      limitations: 'system enumeration only; HID/CMSIS-DAP debug interfaces may not appear here',
    };
    if (!active) {
      // ① 调试门未启用：不调用枚举器（含注入/默认枚举），明确“未枚举”，不能读成无探针。
      return debugEnvelopeOk({
        ...base,
        probes: [],
        unenumerated: 'debug-disabled',
        enumeration: {
          executed: false,
          state: 'debug-disabled',
          reason: 'debug-disabled',
          message: DEBUG_PROBE_ENUMERATION_STATES['debug-disabled'].meaning,
          requiredEnv: [...DEBUG_GATE_REQUIREMENTS.requiredEnv],
          next: `debug gate is disabled (not a no-probe result); enable ${DEBUG_GATE_REQUIREMENTS.enableHint} before enumerating`,
          matched: 0,
          authorized: 0,
          unauthorized: 0,
          unrecognized: 0,
          errors: [],
          target: null,
          unauthorizedProbes: [],
        },
      });
    }
    const enumerator = typeof enumerateProbes === 'function' ? enumerateProbes : defaultEnumerateProbes;
    let result = null;
    let failure = null;
    try {
      result = await enumerator({ scope, ctx, now });
    } catch (error) {
      failure = error;
    }
    const parts = enumerationParts(result);
    const errors = visibleProbeErrorsOf(ctx, parts.errors);
    const failed = failure !== null || (isPlainObject(result) && result.failed === true);
    const authorized = parts.authorized.slice(0, 32);
    // 回填前重新确认：服务仍存活、调用方仍是发起请求的那次注册（不是仅 clientId 相同的复用号）。
    // 注销、root 轮换或 dispose 后放行的旧枚举绝不重新写入选择缓存，也不覆盖新调用方的选择。
    const liveDiscoveryCtx = active && discoveryEpoch !== null
      && typeof ctx?.liveAuthorize === 'function'
      ? ctx.liveAuthorize()
      : null;
    const discoveryStillValid = active && !disposing
      && discoveryEpoch !== null
      && liveDiscoveryCtx !== null
      && liveDiscoveryCtx.discoveryEpoch === discoveryEpoch;
    if (!discoveryStillValid && !failed && authorized.length > 0) {
      discoveryLookupStats.staleWritebacksRejected += 1;
    }
    if (!failed && discoveryStillValid) {
      // 选择绑定到可信调用方与已确认的稳定目标：只更新本次成功发现且已授权的目标条目；
      // 空扫描、错误、无关目标或另一调用方的发现都不覆盖原选择。失效选择只能由原调用方
      // 成功重新发现同一稳定目标后刷新。
      for (const probe of authorized) {
        const targetKey = probeStableTargetKeyOf(probe);
        if (targetKey === null) continue;
        const selectionKey = probeSelectionKeyOf(ctx, scope, targetKey);
        discoveredProbeIdentities.set(selectionKey, probeIdentityFieldsOf(probe));
        invalidatedProbeIdentities.delete(selectionKey);
      }
    }
    const offlineTarget = authorized.length === 0 && parts.matched.length === 0 && !failed && parts.errors.length === 0
      ? offlineTargetOf(scope)
      : null;
    let state;
    let reason;
    if (authorized.length > 0) {
      state = 'connectable';
      reason = null;
    } else if (parts.matched.length > 0) {
      state = 'unauthorized';
      reason = 'probe-not-authorized';
    } else if (offlineTarget !== null) {
      state = 'target-offline';
      reason = 'target-temporarily-offline';
    } else {
      state = 'no-probe';
      reason = failed ? 'enumeration-failed' : 'no-debug-probe-enumerated';
    }
    const stateMeaning = DEBUG_PROBE_ENUMERATION_STATES[state].meaning;
    return debugEnvelopeOk({
      ...base,
      probes: authorized,
      unenumerated: state === 'connectable' ? null : reason,
      enumeration: {
        executed: true,
        state,
        reason,
        message: failed && state === 'no-probe'
          ? '只读枚举失败，无法确认探针是否存在（不是已确认无探针）'
          : stateMeaning,
        ...(state === 'no-probe'
          ? {
            next: failed
              ? 'system enumeration failed while the debug gate is enabled; inspect enumeration.errors and retry'
              : 'debug gate is enabled and system enumeration found no supported probe; verify USB/probe attachment and note HID/CMSIS-DAP interfaces may not appear in system enumeration',
          }
          : {}),
        matched: parts.matched.length,
        authorized: parts.authorized.length,
        unauthorized: parts.unauthorized.length,
        unrecognized: parts.unrecognized,
        errors,
        target: offlineTarget,
        // 越权拒绝不泄露其他项目/设备绑定细节：未授权探针只计数，不回显定位器。
        unauthorizedProbes: [],
        ...(failure === null ? {} : { error: failure?.message ?? String(failure) }),
      },
    });
  }

  function validateOpenParams(params) {
    const problem = fiveToolProblemOf('debug_session', { action: 'open', ...params });
    if (problem !== null) return problem;
    if (TARGET_PROFILE_REGISTRY.resolve(textOf(params.profileRef)).ok !== true) {
      return debugEnvelopeError('unsupported', `不支持的调试配置 ${params.profileRef}`, {
        stage: 'preflight',
        executed: false,
        next: 'set profileRef:"esp32s3" or "stm32u5a5" (supported profiles)',
        details: {
          reason: 'profile-unsupported',
          argument: 'profileRef',
          allowed: [...DEBUG_GATE_REQUIREMENTS.refs.profileRef.enum],
        },
      });
    }
    return null;
  }


  /** 只从受控 ELF 配置表读取 ELF 事实；不接任意路径，解析失败/架构不符在连接/烧录前拒绝。 */
  function loadControlledElfForOpen(ctx, params, scope, profile = targetProfileOfParams(params)) {
    if (profile === null) return { failure: unsupportedProfileFailure(params.profileRef) };
    if (params.elfRef === undefined) return { loadedElf: null };
    const elfRef = textOf(params.elfRef);
    const elfPath = elfRef === null ? null : textOf(elfRegistry[elfRef]);
    if (elfRef === null || elfPath === null) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'permission_denied', {
        reason: 'elf-ref-not-found', stage: 'preflight', requestId: params.requestId,
        ...elfRef === null ? {} : { elfRef },
      });
      return {
        failure: debugEnvelopeError('permission_denied', 'elfRef 不在受控 ELF 配置里', {
          stage: 'preflight',
          executed: false,
          next: 'register or select a controlled elfRef from the ELF registry (required for launch/attach; optional for open)',
          details: {
            reason: 'elf-ref-not-found',
            argument: 'elfRef',
            source: DEBUG_GATE_REQUIREMENTS.refs.elfRef.source,
            requiredFor: [...DEBUG_GATE_REQUIREMENTS.refs.elfRef.requiredFor],
            optionalFor: [...DEBUG_GATE_REQUIREMENTS.refs.elfRef.optionalFor],
          },
        }),
      };
    }
    try {
      const parsed = loadElfFile(resolve(elfPath));
      const expectedMachine = profile.arch === 'arm-cortex-m' ? 'arm' : 'xtensa';
      if (parsed.machineName !== expectedMachine) {
        return {
          failure: debugEnvelopeError('unsupported', `ELF 架构 ${parsed.machineName} 与目标 profile ${profile.profileRef} (${profile.arch}) 不一致`, {
            stage: 'preflight',
            executed: false,
            details: {
              reason: 'elf-architecture-mismatch',
              elfRef,
              expectedArchitecture: profile.arch,
              expectedMachine,
              actualMachine: parsed.machineName,
              actualEMachine: parsed.machine,
            },
          }),
        };
      }
      const symbols = new Map();
      for (const symbol of parsed.symbols) {
        if (!symbols.has(symbol.name)) symbols.set(symbol.name, symbol);
      }
      return {
        loadedElf: {
          ref: elfRef,
          sha256: parsed.sha256,
          size: parsed.size,
          machine: parsed.machineName,
          buildId: parsed.buildId,
          symbolCount: symbols.size,
          symbols,
          match: {
            verified: false,
            basis: `ELF ref ${elfRef} loaded; device firmware build-id/ELF was not read from the target`,
          },
        },
      };
    } catch (error) {
      return {
        failure: debugEnvelopeError('unsupported', `ELF 无法解析：${error?.message ?? error}`, {
          stage: 'preflight',
          executed: false,
          details: { reason: 'elf-invalid', elfRef },
        }),
      };
    }
  }

  function macInText(value) {
    const match = /([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})/.exec(typeof value === 'string' ? value : '');
    return match === null ? null : match[1].toUpperCase();
  }

  /**
   * launch 的 flash 请求必须绑定到本次 debug 的同一目标/探针：
   * 芯片必须与 esp32s3 profile 一致；显式探针序列号必须匹配已绑定探针；
   * 串口会话必须属于同项目且目标 MAC 一致。任何一项无法证明都拒绝在烧录前。
   */
  function launchFlashTargetProblem(flashRequest, { target, probe, scope, workspaceId = null, targetProfile = DEFAULT_TARGET_PROFILE }) {
    if (flashRequest.expectedChip !== null) {
      if (flashChipKey(flashRequest.expectedChip) !== targetProfile.profileRef) {
        return {
          code: 'invalid_argument',
          reason: 'flash-target-chip-mismatch',
          message: `launch flash expectedChip 与 debug profile ${targetProfile.profileRef} 不一致`,
          argument: 'flash',
        };
      }
    }
    if (targetProfile.profileRef === 'stm32u5a5') {
      // U5 只能走 OpenOCD SWD 烧录；防止误路由到 esptool / ESP32 JTAG 后端。
      const backendKey = typeof flashRequest.backend === 'string' ? flashRequest.backend.trim().toLowerCase() : null;
      const transportKey = typeof flashRequest.transport === 'string' ? flashRequest.transport.trim().toLowerCase() : null;
      if ((backendKey !== null && backendKey !== 'openocd')
        || (transportKey !== null && transportKey !== 'swd')) {
        return {
          code: 'invalid_argument',
          reason: 'flash-target-route-invalid',
          message: 'STM32U5A5 launch flash 只能使用 OpenOCD SWD 后端（禁止 esptool/JTAG）',
          argument: 'flash',
        };
      }
    }
    // probeSerial/expectedSerial 只绑定探针真实序列号；绝不与目标身份（U5 UID/deviceId）混用。
    const boundSerial = flashRequest.probeSerial ?? flashRequest.expectedSerial;
    if (boundSerial !== null) {
      const provided = boundSerial.toUpperCase();
      const candidates = [probe?.mac, probe?.adapterSerial, probe?.serial]
        .map((value) => (typeof value === 'string' ? value.toUpperCase() : null))
        .filter((value) => value !== null);
      if (!candidates.includes(provided)) {
        return {
          code: 'permission_denied',
          reason: 'flash-target-mismatch',
          message: 'launch flash 绑定的探针序列号与本次 debug 探针不一致',
          argument: 'flash',
        };
      }
    }
    if (flashRequest.devSessionId !== null) {
      if (serial === null || typeof serial.getSession !== 'function') {
        return {
          code: 'permission_denied',
          reason: 'flash-session-target-unverified',
          message: 'launch flash 的 devSessionId 无法验证是否指向同一目标设备',
          argument: 'flash',
        };
      }
      let session = null;
      try {
        session = serial.getSession(flashRequest.devSessionId, { scope });
      } catch {
        session = null;
      }
      if (session === null) {
        return {
          code: 'permission_denied',
          reason: 'flash-session-not-found',
          message: 'launch flash 的 devSessionId 不在当前项目作用域内',
          argument: 'flash',
        };
      }
      const info = typeof session.getInfo === 'function' ? session.getInfo() : null;
      const identityKind = targetProfile.chip?.deviceRefIdKind ?? 'mac';
      let sessionTarget = null;
      let targetIdentity = null;
      if (identityKind === 'serial') {
        // U5 串口会话绑定的是逻辑目标 UID（stm32u5a5:<24hex>），按 profile 归一后比较；
        // 兼容大小写前缀，但绝不接受非 24-hex UID 或把探针序列号当目标。
        const candidates = [info?.targetDeviceId, info?.deviceId, info?.stableId]
          .filter((value) => typeof value === 'string' && value.trim() !== '');
        for (const candidate of candidates) {
          const canonical = canonicalTargetDeviceId(candidate);
          if (canonical !== null) { sessionTarget = canonical.toUpperCase(); break; }
        }
        const expectedCanonical = canonicalTargetDeviceId(target?.deviceId);
        targetIdentity = expectedCanonical === null ? null : expectedCanonical.toUpperCase();
      } else {
        sessionTarget = macInText(info?.targetDeviceId) ?? macInText(info?.deviceId) ?? macInText(info?.stableId);
        targetIdentity = macInText(target?.mac) ?? macInText(target?.deviceId);
      }
      if (sessionTarget === null || targetIdentity === null || sessionTarget !== targetIdentity) {
        return {
          code: 'permission_denied',
          reason: 'flash-session-target-mismatch',
          message: 'launch flash 的串口会话目标与本次 debug 设备不一致或无法证明',
          argument: 'flash',
        };
      }
    }
    return null;
  }

  /** flash 活体授权：每次真正启动 OpenOCD/驱动前复核令牌、撤销、接管冲突与项目作用域。 */
  function launchFlashExec(ctx, scope, { target, probe, rawProbe, workspaceId = null }) {
    const beforeHardware = async (request = {}, options = null) => {
      const finalSubmit = typeof options?.finalSubmit === 'function' ? options.finalSubmit : null;
      if (finalSubmit === null) return { ok: false, reason: 'final-submit-required' };
      if (openCancellationRequested(ctx)) return { ok: false, reason: 'cancelled' };
      if (typeof ctx?.verifyLiveAuthorization === 'function') {
        let live;
        try {
          live = await ctx.verifyLiveAuthorization({
            action: 'flash',
            impacts: ['write'],
            deviceId: target.deviceId,
            contextAction: null,
            sessionId: null,
          });
        } catch {
          return { ok: false, reason: 'audit-unavailable' };
        }
        if (live?.ok !== true) return { ok: false, reason: live?.reason ?? 'authorization-revoked' };
      }
      if (openCancellationRequested(ctx)) return { ok: false, reason: 'cancelled' };
      const auth = authorizeHostAction(ctx, {
        action: 'flash',
        impacts: ['write'],
        deviceId: target.deviceId,
      });
      if (auth.ok !== true) return { ok: false, reason: auth.reason ?? 'authorization-revoked' };
      const takeover = findTakeoverConflictInternal({
        projectKey: scope.projectKey,
        scope,
        deviceId: target.deviceId,
        probeRef: probe.probeRef,
        probeSerial: probe.mac,
        probeLocator: probe.locator,
        physicalKeys: physicalPortKeysOfProbe(rawProbe),
        workspaceDevSessionId: workspaceId,
      });
      if (takeover !== null) {
        return {
          ok: false,
          code: 'device/busy',
          reason: 'session-taken-over',
          conflictDetails: takeover.details,
        };
      }
      // 从最终同步复核到 finalSubmit() 之间不得再有 await；驱动必须在此同步段启动。
      const submitted = finalSubmit({ ok: true });
      return { ok: true, finalResult: submitted };
    };
    return {
      scope,
      beforeHardware,
      operationId: textOf(ctx?.operationId),
      signal: ctx?.signal ?? null,
      cancelRequested: () => openCancellationRequested(ctx),
    };
  }

  function flashResultFailureEnvelope({ result, phase, message }) {
    const summary = debugFlashOutcomeSummary(result);
    const executed = result?.executed === true;
    const flashOutcome = typeof result?.outcome === 'string' ? result.outcome : 'unknown';
    const flashCode = typeof result?.error?.code === 'string' ? result.error.code : null;
    let code = 'unsupported';
    if (flashCode === 'device/busy' || flashCode === 'flash/port-busy') code = 'busy';
    else if (flashCode === 'session/scope-required') code = 'permission_denied';
    else if (executed || flashOutcome === 'unknown') code = 'state_unknown';
    else if (flashCode !== null && [
      'flash/invalid-plan', 'flash/firmware-missing', 'flash/firmware-mismatch',
      'flash/format-invalid', 'flash/chip-mismatch',
    ].includes(flashCode)) code = 'invalid_argument';
    const outcome = executed ? (flashOutcome === 'unknown' ? 'unknown' : 'failed') : 'not-executed';
    return debugEnvelopeError(code, message, {
      stage: phase === 'plan' ? 'preflight' : 'operation',
      executed,
      retryable: false,
      retry: { auto: false },
      ...(summary.flashId === null ? {} : { reference: summary.flashId }),
      outcome,
      verification: phase === 'plan' ? 'skipped' : (summary.verification ?? 'unknown'),
      details: {
        reason: phase === 'plan' ? 'flash-plan-failed' : 'flash-not-confirmed',
        ...(flashCode === null ? {} : { flashCode }),
        ...(summary.executionPhase === null ? {} : { executionPhase: summary.executionPhase }),
        flash: summary,
      },
    });
  }

  /**
   * launch 的 flash 请求与本次 debug 目标/探针强制绑定：
   * - 未显式 expectedChip 时按 profile 补 esp32s3（PR-1 后端仍会复核实际打开的芯片）；
   * - openocd/openocd-jtag 或 jtag/swd 未显式给探针序列号时补本次已绑定探针序列号，
   *   避免后端配置里的旧序列号把烧录打到另一块板；请求显式给了不同序列号则由
   *   launchFlashTargetProblem 在硬件前拒绝。
   */
  function effectiveLaunchFlashRequest(flashRequest, { target, probe, targetProfile = DEFAULT_TARGET_PROFILE }) {
    const next = { ...flashRequest };
    if (next.expectedChip === null) next.expectedChip = targetProfile.profileRef;
    if (targetProfile.profileRef === 'stm32u5a5' && next.backend === null && next.transport === null) {
      // 缺省即固定到生产 SWD 路由，绝不落入默认顺序里的 esptool/JTAG 后端。
      next.backend = 'openocd';
      next.transport = 'swd';
    }
    let resolvedTransport = next.transport;
    if (resolvedTransport === null && launchFlashCapability !== null
      && typeof launchFlashCapability.resolve === 'function') {
      try {
        const resolved = launchFlashCapability.resolve({ backend: next.backend, transport: next.transport });
        if (resolved?.ok === true) resolvedTransport = resolved.backend?.transport ?? null;
      } catch {
        resolvedTransport = null;
      }
    }
    const probeBound = next.backend === 'openocd' || next.backend === 'openocd-jtag'
      || resolvedTransport === 'jtag' || resolvedTransport === 'swd';
    if (probeBound && next.probeSerial === null && next.expectedSerial === null) {
      const boundSerial = textOf(probe?.adapterSerial) ?? textOf(probe?.mac) ?? textOf(target?.mac);
      if (boundSerial !== null) {
        next.probeSerial = boundSerial;
        next.expectedSerial = boundSerial;
      }
    }
    return next;
  }

  /**
   * launch/attach 在既有 open 预占与物理端口锁内执行的前置步骤：
   * - launch：先经 PR-1 flash 契约做无硬件 plan 校验，再读取板载身份；不一致/未知时
   *   以 Host 活体授权执行 flash，只有确认成功且目标/ELF 绑定一致才允许继续开调；
   * - attach：只读取板载身份并比较，绝不调用 flash 能力；不一致/未知只产生告警。
   */
  async function prepareLaunchAttachPreOpen({
    ctx, params, scope, target, probe, rawProbe, reservation, workspaceId, loadedElf, mode, normalized, state,
  }) {
    const activeProfile = targetProfileOfParams({ ...params, ...(isPlainObject(normalized) ? normalized : {}) });
    if (activeProfile === null) return { failure: unsupportedProfileFailure(params.profileRef) };
    const topPolicyAliases = resolveStm32U5AccessPolicyAliases({
      accessPolicy: normalized?.accessPolicy ?? params?.accessPolicy,
      securityPolicy: normalized?.securityPolicy ?? params?.securityPolicy,
    });
    if (topPolicyAliases.ok !== true) {
      return {
        failure: debugEnvelopeError(topPolicyAliases.error.code, topPolicyAliases.error.message, {
          stage: 'validate', executed: false,
          details: { ...(topPolicyAliases.error.details ?? {}), argument: 'accessPolicy' },
        }),
      };
    }
    const topAccessPolicy = topPolicyAliases.policy;
    if (topAccessPolicy !== null) {
      if (activeProfile.profileRef !== TARGET_PROFILE_STM32U5A5) {
        return {
          failure: debugEnvelopeError('invalid_argument', 'accessPolicy 仅支持 STM32U5A5 目标策略', {
            stage: 'validate', executed: false,
            details: { reason: 'access-policy-unsupported', argument: 'accessPolicy', profileRef: activeProfile.profileRef },
          }),
        };
      }
      const topPolicyCheck = validateStm32U5A5AccessPolicy(topAccessPolicy);
      if (topPolicyCheck.ok !== true) {
        return {
          failure: debugEnvelopeError(topPolicyCheck.error.code, topPolicyCheck.error.message, {
            stage: 'validate', executed: false,
            details: { ...(topPolicyCheck.error.details ?? {}), argument: 'accessPolicy' },
          }),
        };
      }
    }
    const flashSpec = normalized.flash;
    let planRequest = flashSpec === null
      ? null
      : effectiveLaunchFlashRequest(flashSpec.planRequest, { target, probe, targetProfile: activeProfile });
    if (planRequest !== null) {
      const flashPolicyAliases = resolveStm32U5AccessPolicyAliases({
        accessPolicy: planRequest.accessPolicy,
        securityPolicy: planRequest.securityPolicy,
      });
      if (flashPolicyAliases.ok !== true) {
        return {
          failure: debugEnvelopeError(flashPolicyAliases.error.code, flashPolicyAliases.error.message, {
            stage: 'validate', executed: false,
            details: { ...(flashPolicyAliases.error.details ?? {}), argument: 'flash' },
          }),
        };
      }
      const flashAccessPolicy = flashPolicyAliases.policy;
      let effectivePolicy = topAccessPolicy;
      if (topAccessPolicy !== null && flashAccessPolicy !== null) {
        const crossConflict = resolveStm32U5AccessPolicyAliases({
          accessPolicy: topAccessPolicy,
          securityPolicy: flashAccessPolicy,
        });
        if (crossConflict.ok !== true) {
          return {
            failure: debugEnvelopeError('invalid_argument', 'debug_session 顶层安全策略与 flash 安全策略矛盾，拒绝继续', {
              stage: 'validate', executed: false,
              details: { reason: 'access-policy-conflict', argument: 'flash' },
            }),
          };
        }
      }
      if (effectivePolicy === null) effectivePolicy = flashAccessPolicy;
      if (effectivePolicy !== null) {
        if (activeProfile.profileRef !== TARGET_PROFILE_STM32U5A5) {
          return {
            failure: debugEnvelopeError('invalid_argument', 'accessPolicy 仅支持 STM32U5A5 目标策略', {
              stage: 'validate', executed: false,
              details: { reason: 'access-policy-unsupported', argument: 'flash', profileRef: activeProfile.profileRef },
            }),
          };
        }
        const flashPolicyCheck = validateStm32U5A5AccessPolicy(effectivePolicy);
        if (flashPolicyCheck.ok !== true) {
          return {
            failure: debugEnvelopeError(flashPolicyCheck.error.code, flashPolicyCheck.error.message, {
              stage: 'validate', executed: false,
              details: { ...(flashPolicyCheck.error.details ?? {}), argument: 'flash' },
            }),
          };
        }
        const { securityPolicy: _ignoredSecurityPolicy, ...restPlanRequest } = planRequest;
        planRequest = { ...restPlanRequest, accessPolicy: effectivePolicy };
      }
    }
    let plannedImageSha = null;
    let plannedImageSize = null;
    let plannedOffset = null;
    let plannedChipKey = null;
    let plannedBackend = null;
    let plannedTransport = null;
    let plannedBinding = null;
    let planResult = null;
    if (mode === 'launch' && flashSpec !== null) {
      if (launchFlashCapability === null) {
        return {
          failure: debugEnvelopeError('unsupported', 'launch 烧录对齐缺少多后端 flash 能力', {
            stage: 'preflight', executed: false,
            details: { reason: 'flash-unavailable' },
          }),
        };
      }
      if (planRequest.verify !== true) {
        return {
          failure: debugEnvelopeError('invalid_argument', 'launch 烧录对齐必须启用写入校验（verify:true），拒绝未校验写入', {
            stage: 'preflight', executed: false,
            details: { reason: 'flash-verify-required', argument: 'flash' },
          }),
        };
      }
      const bindingProblem = launchFlashTargetProblem(planRequest, { target, probe, scope, workspaceId, targetProfile: activeProfile });
      if (bindingProblem !== null) {
        return {
          failure: debugEnvelopeError(bindingProblem.code, bindingProblem.message, {
            stage: 'preflight', executed: false,
            details: {
              reason: bindingProblem.reason,
              ...(bindingProblem.argument === undefined ? {} : { argument: bindingProblem.argument }),
            },
          }),
        };
      }
      if (openCancellationRequested(ctx)) {
        return {
          failure: debugEnvelopeError('cancelled', '取消发生在烧录校验前', {
            stage: 'preflight', executed: false, details: { reason: 'cancelled-before-flash' },
          }),
        };
      }
      const planExec = launchFlashExec(ctx, scope, { target, probe, rawProbe, workspaceId });
      try {
        planResult = await launchFlashCapability.execute(planRequest, planExec);
      } catch (error) {
        return {
          failure: debugEnvelopeError('unsupported', `launch 烧录前校验失败：${error?.message ?? error}`, {
            stage: 'preflight', executed: false, details: { reason: 'flash-plan-failed' },
          }),
        };
      }
      const planSummary = debugFlashOutcomeSummary(planResult);
      state.plan = { ...planSummary, performed: false, phase: 'plan' };
      if (planResult?.ok !== true || planResult?.action !== 'plan' || planResult?.executed === true) {
        return {
          failure: flashResultFailureEnvelope({ result: planResult, phase: 'plan', message: 'launch 烧录前校验失败，未进入烧录或调试' }),
        };
      }
      const planDoc = isPlainObject(planResult.plan) ? planResult.plan : planResult;
      const plannedIdentity = normalizePlannedFirmware(planResult);
      plannedImageSha = plannedIdentity.imageSha256;
      plannedImageSize = Number.isInteger(planDoc.size)
        ? planDoc.size
        : (Number.isInteger(planDoc.firmware?.size)
          ? planDoc.firmware.size
          : (Number.isInteger(plannedIdentity.imageSize) ? plannedIdentity.imageSize : null));
      plannedOffset = textOf(planDoc.offset)
        ?? textOf(isPlainObject(planDoc.firmware) ? planDoc.firmware.offset : null);
      plannedChipKey = flashChipKey(
        planDoc.chip ?? (isPlainObject(planDoc.firmware) ? planDoc.firmware.chip : null),
      );
      plannedBackend = textOf(planResult.backend) ?? textOf(planDoc.backend);
      plannedTransport = textOf(planResult.transport) ?? textOf(planDoc.transport);
      if (plannedImageSha === null) {
        return {
          failure: debugEnvelopeError('invalid_argument', 'launch 烧录计划缺少镜像摘要，拒绝写入或开调', {
            stage: 'preflight', executed: false,
            details: { reason: 'flash-plan-invalid' },
          }),
        };
      }
      if (planRequest.sha256 !== null && planRequest.sha256 !== plannedImageSha) {
        return {
          failure: debugEnvelopeError('invalid_argument', '烧录计划镜像摘要与请求固定值不一致，拒绝写入', {
            stage: 'preflight', executed: false,
            details: {
              reason: 'flash-plan-mismatch',
              expected: { imageSha256: planRequest.sha256 },
              actual: { imageSha256: plannedImageSha },
            },
          }),
        };
      }
      if (plannedImageSize === null) {
        return {
          failure: debugEnvelopeError('invalid_argument', 'launch 烧录计划缺少镜像大小，拒绝写入或开调', {
            stage: 'preflight', executed: false,
            details: { reason: 'flash-plan-invalid' },
          }),
        };
      }
      if (planRequest.size !== null && planRequest.size !== plannedImageSize) {
        return {
          failure: debugEnvelopeError('invalid_argument', '烧录计划镜像大小与请求固定值不一致，拒绝写入', {
            stage: 'preflight', executed: false,
            details: {
              reason: 'flash-plan-mismatch',
              expected: { imageSize: planRequest.size },
              actual: { imageSize: plannedImageSize },
            },
          }),
        };
      }
      if (planRequest.offset !== null && plannedOffset !== null
        && planRequest.offset.toLowerCase() !== plannedOffset.toLowerCase()) {
        return {
          failure: debugEnvelopeError('invalid_argument', '烧录计划写入偏移与请求不一致，拒绝写入', {
            stage: 'preflight', executed: false,
            details: {
              reason: 'flash-plan-mismatch',
              expected: { offset: planRequest.offset },
              actual: { offset: plannedOffset },
            },
          }),
        };
      }
      if (planRequest.expectedChip !== null && plannedChipKey !== null
        && plannedChipKey !== flashChipKey(planRequest.expectedChip)) {
        return {
          failure: debugEnvelopeError('invalid_argument', '烧录计划芯片与本次 debug 目标不一致，拒绝写入', {
            stage: 'preflight', executed: false,
            details: {
              reason: 'flash-target-chip-mismatch',
              expected: { chip: flashChipKey(planRequest.expectedChip) },
              actual: { chip: plannedChipKey },
            },
          }),
        };
      }
      if (planRequest.backend !== null && plannedBackend !== null && plannedBackend !== planRequest.backend) {
        return {
          failure: debugEnvelopeError('invalid_argument', '烧录计划后端与请求不一致，拒绝写入', {
            stage: 'preflight', executed: false,
            details: { reason: 'flash-plan-mismatch', expected: { backend: planRequest.backend }, actual: { backend: plannedBackend } },
          }),
        };
      }
      if (planRequest.transport !== null && plannedTransport !== null && plannedTransport !== planRequest.transport) {
        return {
          failure: debugEnvelopeError('invalid_argument', '烧录计划传输与请求不一致，拒绝写入', {
            stage: 'preflight', executed: false,
            details: { reason: 'flash-plan-mismatch', expected: { transport: planRequest.transport }, actual: { transport: plannedTransport } },
          }),
        };
      }
      if (planDoc.verify === false) {
        return {
          failure: debugEnvelopeError('invalid_argument', '烧录计划关闭了写入校验，拒绝进入烧录', {
            stage: 'preflight', executed: false,
            details: { reason: 'flash-verify-required', argument: 'flash' },
          }),
        };
      }
      if (plannedIdentity.sourceElfSha256 !== null && plannedIdentity.sourceElfSha256 !== loadedElf.sha256) {
        return {
          failure: debugEnvelopeError('invalid_argument', '烧录计划固件指纹绑定的源 ELF 与本次 ELF 不一致', {
            stage: 'preflight', executed: false,
            details: {
              reason: 'flash-elf-mismatch',
              expected: { elfSha256: loadedElf.sha256 },
              actual: { sourceElfSha256: plannedIdentity.sourceElfSha256 },
            },
          }),
        };
      }
      plannedBinding = plannedIdentity.sourceElfSha256 === null
        ? null
        : { sourceElfSha256: plannedIdentity.sourceElfSha256 };
    }

    let firmwareRaw = null;
    let readFailed = false;
    if (firmwareIdentityReader !== null) {
      try {
        firmwareRaw = await firmwareIdentityReader({
          ctx,
          scope,
          mode,
          target: { deviceId: target.deviceId, mac: target.mac },
          probe: {
            probeRef: probe.probeRef,
            mac: probe.mac,
            locator: probe.locator,
            adapterSerial: probe.adapterSerial ?? null,
          },
          elf: { ref: loadedElf.ref, sha256: loadedElf.sha256, buildId: loadedElf.buildId },
        });
      } catch {
        readFailed = true;
        firmwareRaw = null;
      }
    }
    const comparison = compareDebugElfWithFirmware({
      elf: { sha256: loadedElf.sha256, buildId: loadedElf.buildId },
      firmware: firmwareRaw,
      plannedFirmware: planResult?.plan ?? planResult ?? null,
    });
    state.comparison = comparison;
    state.readFailed = readFailed;
    const warnings = debugLaunchAttachWarnings({ mode, comparison, readFailed });
    state.warnings = warnings;

    if (mode === 'attach') {
      state.flashSummary = null;
      loadedElf.match = comparison.status === 'match'
        ? { verified: true, basis: comparison.basis }
        : {
          verified: false,
          basis: `attach: ${comparison.basis}${comparison.reason === null ? '' : ` (${comparison.reason})`}; attach never flashes`,
        };
      return { ok: true, comparison, warnings, flash: null, readFailed };
    }

    if (comparison.status === 'match') {
      state.flashSummary = null;
      loadedElf.match = { verified: true, basis: comparison.basis };
      return { ok: true, comparison, warnings, flash: null, readFailed };
    }
    if (flashSpec === null) {
      return {
        failure: debugEnvelopeError('unsupported', 'ELF 与板载固件不一致或无法证明一致，launch 需要 flash 配置按需烧录对齐', {
          stage: 'preflight', executed: false,
          details: { reason: 'flash-config-required', comparison },
        }),
      };
    }
    if (plannedBinding === null || plannedBinding.sourceElfSha256 !== loadedElf.sha256) {
      return {
        failure: debugEnvelopeError('invalid_argument', '缺少可信 ELF→镜像绑定（无法证明待写入 BIN 来自受控 ELF），拒绝写入', {
          stage: 'preflight', executed: false,
          details: {
            reason: 'flash-elf-binding-unproven',
            expected: { elfSha256: loadedElf.sha256 },
            actual: { sourceElfSha256: plannedBinding?.sourceElfSha256 ?? null },
          },
        }),
      };
    }
    if (plannedImageSha === null || plannedImageSize === null) {
      return {
        failure: debugEnvelopeError('invalid_argument', '烧录计划缺少可固定的镜像指纹，拒绝写入', {
          stage: 'preflight', executed: false,
          details: { reason: 'flash-plan-invalid' },
        }),
      };
    }
    if (openCancellationRequested(ctx)) {
      return {
        failure: debugEnvelopeError('cancelled', '取消发生在烧录前', {
          stage: 'preflight', executed: false, details: { reason: 'cancelled-before-flash' },
        }),
      };
    }
    // 固定计划对应的镜像摘要/大小/偏移/芯片/后端/探针绑定；执行请求只认这份快照。
    const executeRequest = Object.freeze({
      ...planRequest,
      action: 'flash',
      dryRun: false,
      backend: plannedBackend ?? planRequest.backend ?? null,
      transport: plannedTransport ?? planRequest.transport ?? null,
      sha256: plannedImageSha,
      expectedSha256: plannedImageSha,
      sourceElfSha256: loadedElf.sha256,
      verify: true,
      size: plannedImageSize,
      ...(plannedOffset === null ? {} : { offset: plannedOffset }),
      ...(plannedChipKey === null ? {} : { expectedChip: plannedChipKey }),
    });
    const flashExec = launchFlashExec(ctx, scope, { target, probe, rawProbe, workspaceId });
    let flashResult;
    try {
      const returned = await launchFlashCapability.execute(executeRequest, flashExec);
      flashResult = normalizeLaunchFlashEvidence(returned);
    } catch (error) {
      const rawEvidence = flashThrownEvidenceOf(error);
      const baseEvidence = rawEvidence === null
        ? {
          ok: false,
          error: {
            code: 'flash/outcome-unknown',
            message: 'launch flash capability threw',
            details: { reason: 'flash-outcome-unknown' },
          },
          executionPhase: 'phase-unknown',
          executed: true,
          outcome: 'unknown',
          verification: 'unknown',
          device: 'unverified',
          processesStarted: 0,
          action: executeRequest.action,
          backend: executeRequest.backend,
          transport: executeRequest.transport,
          retry: { auto: false },
        }
        : {
          ...rawEvidence,
          ok: false,
          ...(isPlainObject(rawEvidence.error)
            ? {}
            : {
              error: {
                code: 'flash/outcome-unknown',
                message: 'launch flash capability threw',
                details: { reason: 'flash-outcome-unknown' },
              },
            }),
          action: rawEvidence.action ?? executeRequest.action,
          backend: rawEvidence.backend ?? executeRequest.backend,
          transport: rawEvidence.transport ?? executeRequest.transport,
        };
      const evidence = normalizeLaunchFlashEvidence(baseEvidence);
      const preSubmit = evidence.executionPhase === 'pre-submit' || evidence.executionPhase === 'open-only';
      if (!preSubmit) {
        evidence.executed = true;
        if (evidence.outcome === 'succeeded' || evidence.outcome === 'not-executed') evidence.outcome = 'unknown';
        if (evidence.verification === 'skipped') evidence.verification = 'unknown';
      }
      evidence.ok = false;
      const summary = debugFlashOutcomeSummary(evidence);
      state.flashSummary = { ...summary, performed: evidence.executed === true, phase: 'flash' };
      return {
        failure: debugEnvelopeError(
          'state_unknown',
          preSubmit
            ? 'launch 烧录在提交前失败，未打开调试'
            : 'launch 烧录执行异常，可能已写入且结果未知，拒绝打开调试，禁止自动重试',
          {
            stage: 'operation',
            executed: evidence.executed === true,
            retryable: false,
            outcome: preSubmit ? 'not-executed' : 'unknown',
            verification: summary.verification,
            retry: { auto: false },
            ...(summary.flashId === null ? {} : { reference: summary.flashId }),
            details: {
              reason: preSubmit ? 'flash-pre-submit-failed' : 'flash-outcome-unknown',
              executionPhase: evidence.executionPhase,
              ...(typeof evidence.submitted === 'boolean' ? { submitted: evidence.submitted } : {}),
              flash: summary,
            },
          },
        ),
      };
    }
    const summary = debugFlashOutcomeSummary(flashResult);
    state.flashSummary = { ...summary, performed: flashResult?.executed === true, phase: 'flash' };
    if (!(flashResult?.ok === true && flashResult?.executed === true
      && flashResult?.outcome === 'succeeded' && flashResult?.verification === 'passed'
      && flashResult?.cleanup?.ok !== false)) {
      if (flashResult?.ok === true && flashResult?.executed === true
        && flashResult?.outcome === 'succeeded' && flashResult?.verification !== 'passed') {
        return {
          failure: debugEnvelopeError('state_unknown', 'launch 烧录未确认本次写入校验通过，拒绝打开调试', {
            stage: 'operation', executed: true, retryable: false, outcome: 'unknown',
            verification: summary.verification,
            retry: { auto: false },
            ...(summary.flashId === null ? {} : { reference: summary.flashId }),
            details: {
              reason: 'flash-verification-not-passed',
              ...(summary.executionPhase === null ? {} : { executionPhase: summary.executionPhase }),
              flash: summary,
            },
          }),
        };
      }
      return {
        failure: flashResultFailureEnvelope({
          result: flashResult,
          phase: 'flash',
          message: 'launch 烧录对齐未确认成功，拒绝打开调试',
        }),
      };
    }
    if (typeof flashResult.deviceId === 'string' && flashResult.deviceId !== ''
      && flashResult.deviceId.toUpperCase() !== target.deviceId.toUpperCase()) {
      return {
        failure: debugEnvelopeError('state_unknown', '烧录回执目标设备与 launch 目标不一致，拒绝打开调试', {
          stage: 'operation', executed: true, retryable: false, outcome: 'unknown', verification: summary.verification,
          reference: summary.flashId ?? undefined,
          details: { reason: 'flash-target-mismatch', flash: summary },
        }),
      };
    }
    if (typeof flashResult.probeSerial === 'string' && flashResult.probeSerial !== '') {
      const observedSerial = flashResult.probeSerial.toUpperCase();
      // 只与探针序列号绑定字段比较，不与目标 UID/设备身份混用。
      const candidates = [probe?.mac, probe?.adapterSerial, probe?.serial]
        .map((value) => (typeof value === 'string' ? value.toUpperCase() : null))
        .filter((value) => value !== null);
      if (!candidates.includes(observedSerial)) {
        return {
          failure: debugEnvelopeError('state_unknown', '烧录回执探针身份与 launch 绑定不一致，拒绝打开调试', {
            stage: 'operation', executed: true, retryable: false, outcome: 'unknown', verification: summary.verification,
            reference: summary.flashId ?? undefined,
            details: { reason: 'flash-probe-target-mismatch', flash: summary },
          }),
        };
      }
    }
    const flashIdentity = normalizePlannedFirmware(flashResult);
    if (flashIdentity.sourceElfSha256 === null) {
      return {
        failure: debugEnvelopeError('state_unknown', '烧录回执缺少可信 ELF→镜像绑定证据，拒绝交付调试', {
          stage: 'operation', executed: true, retryable: false, outcome: 'unknown', verification: summary.verification,
          reference: summary.flashId ?? undefined,
          details: {
            reason: 'flash-elf-binding-unproven',
            expected: { elfSha256: loadedElf.sha256 },
            actual: { sourceElfSha256: null },
            flash: summary,
          },
        }),
      };
    }
    if (flashIdentity.sourceElfSha256 !== loadedElf.sha256) {
      return {
        failure: debugEnvelopeError('state_unknown', '烧录固件指纹绑定的源 ELF 与本次 ELF 不一致，拒绝打开调试', {
          stage: 'operation', executed: true, retryable: false, outcome: 'unknown', verification: summary.verification,
          reference: summary.flashId ?? undefined,
          details: {
            reason: 'flash-elf-mismatch',
            expected: { elfSha256: loadedElf.sha256 },
            actual: { sourceElfSha256: flashIdentity.sourceElfSha256 },
            flash: summary,
          },
        }),
      };
    }
    const flashImageSha = flashIdentity.imageSha256;
    if (flashImageSha === null || flashImageSha !== plannedImageSha) {
      return {
        failure: debugEnvelopeError('state_unknown', '烧录回执镜像指纹与已固定计划不一致，拒绝打开调试', {
          stage: 'operation', executed: true, retryable: false, outcome: 'unknown', verification: summary.verification,
          reference: summary.flashId ?? undefined,
          details: {
            reason: 'flash-image-mismatch',
            expected: { imageSha256: plannedImageSha },
            actual: { imageSha256: flashImageSha },
            flash: summary,
          },
        }),
      };
    }
    const flashChipKeyValue = flashChipKey(
      flashResult.chip ?? flashResult.plan?.chip ?? (isPlainObject(flashResult.plan?.firmware) ? flashResult.plan.firmware.chip : null),
    );
    if (plannedChipKey !== null && flashChipKeyValue !== null && flashChipKeyValue !== plannedChipKey) {
      return {
        failure: debugEnvelopeError('state_unknown', '烧录回执芯片与已固定计划不一致，拒绝打开调试', {
          stage: 'operation', executed: true, retryable: false, outcome: 'unknown', verification: summary.verification,
          reference: summary.flashId ?? undefined,
          details: {
            reason: 'flash-target-chip-mismatch',
            expected: { chip: plannedChipKey },
            actual: { chip: flashChipKeyValue },
            flash: summary,
          },
        }),
      };
    }
    if (openCancellationRequested(ctx)) {
      return {
        failure: debugEnvelopeError('cancelled', '取消发生在烧录完成后、打开调试前', {
          stage: 'operation', executed: true, retryable: false, outcome: 'unknown', verification: summary.verification,
          reference: summary.flashId ?? undefined,
          details: { reason: 'cancelled-after-flash', flash: summary },
        }),
      };
    }
    loadedElf.match = {
      verified: true,
      basis: `launch flashed firmware verified and bound to controlled ELF (${comparison.status}; ${comparison.basis})`,
    };
    return { ok: true, comparison, warnings, flash: summary, readFailed };
  }

  function decorateLaunchAttachResult(result, mode, state) {
    const warnings = Array.isArray(state.warnings) ? state.warnings : [];
    const launchInfo = mode === 'launch'
      ? {
        mode: 'launch',
        comparison: state.comparison ?? null,
        ...(state.plan === undefined || state.plan === null ? {} : { plan: state.plan }),
        flash: state.flashSummary === null || state.flashSummary === undefined
          ? { performed: false, phase: 'not-needed' }
          : state.flashSummary,
        warnings,
      }
      : {
        mode: 'attach',
        comparison: state.comparison ?? null,
        neverFlashes: true,
        warnings,
      };
    if (isPlainObject(result) && result.ok === true) {
      const value = isPlainObject(result.value) ? { ...result.value } : {};
      value.mode = mode;
      value.warnings = warnings;
      if (mode === 'launch') value.launch = launchInfo;
      else value.attach = launchInfo;
      return { ...result, value, warnings };
    }
    if (isPlainObject(result) && isPlainObject(result.error)) {
      const details = { ...(isPlainObject(result.error.details) ? result.error.details : {}) };
      if (mode === 'launch') details.launch = launchInfo;
      else details.attach = launchInfo;
      details.warnings = warnings;
      const error = { ...result.error, details };
      const decorated = { ...result, error, warnings };
      if (mode === 'launch' && state.flashSummary?.executed === true) {
        decorated.executed = true;
        error.executed = true;
        if (decorated.outcome === undefined || decorated.outcome === 'not-executed') {
          decorated.outcome = state.flashSummary.outcome === 'unknown' ? 'unknown' : 'failed';
        }
      }
      return decorated;
    }
    return result;
  }

  const MAC_IN_TEXT = /([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})/;

  function parseDeviceRefOf(deviceRef, profile = DEFAULT_TARGET_PROFILE) {
    const parsed = parseTargetDeviceRef(deviceRef, profile);
    if (parsed === null) return null;
    if ((profile.chip?.deviceRefIdKind ?? 'mac') === 'mac') return parsed;
    return { ...parsed, mac: parsed.mac ?? parsed.serial, serial: parsed.serial ?? parsed.mac };
  }

  function probeMacOf(probe, profile = DEFAULT_TARGET_PROFILE) {
    if (!isPlainObject(probe)) return null;
    const probeKindIsCmsis = probeTargetProfileId(probe) === CMSIS_DAP_V2_PROBE_PROFILE.id;
    if ((profile?.chip?.deviceRefIdKind ?? 'mac') === 'serial' || probeKindIsCmsis) {
      // 探针序列号与 U5 目标 UID 解耦：用探针 profile 的序列号规则，而不是目标 24-hex UID 规则。
      const probeProfile = probeProfileForTargetProfile(profile);
      const pattern = probeProfile?.serialPattern instanceof RegExp
        ? probeProfile.serialPattern
        : (CMSIS_DAP_V2_PROBE_PROFILE.serialPattern instanceof RegExp
          ? CMSIS_DAP_V2_PROBE_PROFILE.serialPattern
          : /^[A-Za-z0-9._:-]{1,128}$/);
      for (const key of ['serial', 'serialNumber', 'probeSerial', 'mac']) {
        const value = textOf(probe[key]);
        if (value !== null && pattern.test(value)) return value;
      }
      const locator = textOf(probe.locator);
      if (locator !== null) {
        const last = locator.slice(locator.lastIndexOf(':') + 1);
        if (pattern.test(last)) return last;
      }
      return null;
    }
    for (const key of ['mac', 'deviceMac', 'serial', 'serialNumber']) {
      const value = textOf(probe[key]);
      if (value !== null && MAC_PATTERN.test(value)) return value.toUpperCase();
    }
    for (const key of ['locator', 'deviceId']) {
      const value = textOf(probe[key]);
      if (value === null) continue;
      const match = MAC_IN_TEXT.exec(value);
      if (match !== null) return match[1].toUpperCase();
    }
    return null;
  }

  /**
   * S1：open 前把 probeRef/deviceRef 绑定到一个可验证的物理探针定位器。
   * 没有枚举命中、重复候选、身份无法无损确认、与 deviceRef 不一致或目标不唯一时，
   * 都在 spawn/连接/目标干预前明确拒绝；适配器另行用 adapter serial 选中该探针。
   */
  function probeTargetProfileId(probe) {
    const explicit = textOf(probe?.id) ?? textOf(probe?.probeProfileId) ?? textOf(probe?.probeProfileRef);
    if (explicit !== null) return explicit;
    if (textOf(probe?.protocol) === CMSIS_DAP_V2_PROBE_PROFILE.protocol
      || textOf(probe?.transport) === CMSIS_DAP_V2_PROBE_PROFILE.transport) return CMSIS_DAP_V2_PROBE_PROFILE.id;
    return ESP32S3_PROBE_PROFILE.id;
  }

  async function resolveProbeBinding(ctx, params, scope, target, phase = 'probe-check') {
    const activeProfile = targetProfileOfParams(params);
    if (activeProfile === null) return { failure: unsupportedProfileFailure(params.profileRef) };
    const targetIdentityKind = activeProfile.chip?.deviceRefIdKind ?? 'mac';
    const presenceMac = targetIdentityKind === 'serial' ? null : target.mac;
    const probeRef = textOf(params.probeRef);
    const enumerator = typeof enumerateProbes === 'function' ? enumerateProbes : defaultEnumerateProbes;
    let result = null;
    let threw = false;
    try {
      result = await enumerator({ scope, ctx, now });
    } catch {
      threw = true;
      result = null;
    }
    const parts = enumerationParts(result);
    const errors = visibleProbeErrorsOf(ctx, parts.errors);
    const failed = threw || result === null || result === undefined
      || (isPlainObject(result) && result.failed === true);
    const list = parts.authorized;
    const canonicalRequestedProbeRef = canonicalProbeRefOf(probeRef);
    const matches = canonicalRequestedProbeRef === null
      ? []
      : list.filter((entry) => canonicalProbeRefOf(entry?.probeRef) === canonicalRequestedProbeRef);
    if (matches.length === 0) {
      const presence = probePresenceOfParts(parts, {
        probeRef, mac: presenceMac, failed, errors, scope, ctx, profile: activeProfile,
      });
      // 请求的 probeRef 未在已授权枚举中命中时，身份不一致仍按未命中脱敏拒绝；
      // 但设备身份已知且确认缺席（含 PnP 明确 interface-not-present）统一走 F2 离线拒绝。
      if (targetIdentityKind !== 'serial' && presence.offline && presence.reason !== 'identity-changed') {
        invalidateProbeSelectionForAbsence(ctx, scope, { mac: presenceMac, probeRef });
        return { failure: offlineProbeFailure(presence) };
      }
      return {
        failure: debugEnvelopeError('permission_denied', '请求的探针不在受控探针枚举里，拒绝连接', {
          stage: 'preflight', executed: false,
          details: {
            reason: 'probe-ref-not-found',
            enumerated: list.length,
            ...(errors.length === 0 ? {} : { enumerationErrors: errors }),
            ...(presence.offline ? offlineFactsOf(presence) : {}),
          },
        }),
      };
    }
    if (matches.length > 1) {
      return {
        failure: debugEnvelopeError('permission_denied', `probeRef ${probeRef} 匹配到多个候选探针，目标不唯一`, {
          stage: 'preflight', executed: false,
          details: { reason: 'probe-ref-ambiguous', probeRef, candidates: matches.length },
        }),
      };
    }
    const probe = matches[0];
    if (probe.present === false) {
      const basePresence = probePresenceOfParts(parts, { probeRef, mac: presenceMac, failed, errors, scope, ctx, profile: activeProfile });
      const presence = {
        ...basePresence,
        offline: true,
        reason: basePresence.identityChanged === true ? 'identity-changed' : 'device-unplugged',
        probePresent: false,
      };
      if (presence.identityChanged !== true) {
        invalidateProbeSelectionForAbsence(ctx, scope, { mac: presenceMac, probeRef });
      }
      return { failure: offlineProbeFailure(presence) };
    }
    const mac = probeMacOf(probe, activeProfile);
    if (mac === null) {
      return {
        failure: debugEnvelopeError('permission_denied', `probeRef ${probeRef} 无法无损确认物理身份，拒绝连接`, {
          stage: 'preflight', executed: false,
          details: { reason: 'probe-identity-unverified', probeRef },
        }),
      };
    }
    const compatibility = probeTargetCompatibilityProblem(probe, activeProfile);
    if (compatibility !== null) {
      return {
        failure: debugEnvelopeError(compatibility.code, compatibility.message, {
          stage: 'preflight', executed: false,
          details: { ...(compatibility.details ?? {}), probeRef },
        }),
      };
    }
    const identityCheck = activeProfile.identityVerifier({
      deviceRef: target.deviceId,
      probe: { mac, serial: mac, serialNumber: mac, probeRef },
    });
    if (identityCheck.ok !== true) {
      return {
        failure: debugEnvelopeError('permission_denied', `probeRef ${probeRef} 指向探针 ${mac} 与 deviceRef ${target.mac} 不一致`, {
          stage: 'authorize', executed: false,
          details: {
            reason: 'device-mismatch',
            expected: target.deviceId,
            actual: `${activeProfile.chip.deviceIdPrefix}:${mac}`,
            probeRef,
            probeMac: mac,
          },
        }),
      };
    }
    const sameTarget = targetIdentityKind === 'serial' ? [] : list.filter((entry) => {
      const identity = probeMacOf(entry, activeProfile);
      return identity !== null && identity.toUpperCase() === String(target.mac).toUpperCase();
    });
    if (sameTarget.length > 1) {
      return {
        failure: debugEnvelopeError('permission_denied', `目标 ${target.mac} 对应多个候选探针，目标不唯一`, {
          stage: 'preflight', executed: false,
          details: { reason: 'target-ambiguous', deviceId: target.deviceId, candidates: sameTarget.map((entry) => textOf(entry?.probeRef)) },
        }),
      };
    }
    const discoveredIdentity = findDiscoveredProbeSelection(ctx, scope, probe, activeProfile);
    if (discoveredIdentity !== null && probeIdentityChanged(discoveredIdentity, probe, activeProfile)) {
      return {
        failure: debugEnvelopeError('permission_denied', `probeRef ${probeRef} 的物理身份自发现后已变化，拒绝连接；请重新发现稳定目标`, {
          stage: 'authorize', executed: false,
          details: { reason: 'probe-identity-changed', phase, probeRef },
        }),
      };
    }
    const locator = textOf(probe.locator) ?? textOf(probe.serialNumber) ?? mac;
    const portGroup = probePortGroupOf(probe) ?? locator.toUpperCase();
    const availablePortGroups = new Set(
      list.map((entry) => probePortGroupOf(entry)).filter((value) => value !== null),
    ).size;
    return {
      ok: true,
      binding: {
        probeRef,
        mac,
        adapterSerial: mac,
        locator,
        portGroup,
        kind: textOf(probe.kind) ?? 'probe',
        serial: mac,
        availableProbes: list.length,
        availablePortGroups,
        rawProbe: probe,
        probeProfileId: probeTargetProfileId(probe),
      },
    };
  }

  /**
   * 五工具动作级自动判定：capture/control/experiment/trace 均不经人工审批，
   * 由项目令牌作用域 + 真实设备绑定 + 动作影响 + 有效期/撤权记录在干预前复核。
   * 请求体自报 grantRef / cleanupGrantRef / approved / full 不参与判定，仅作审计标签。
   */
  async function requireGrant(ctx, params, scope, {
    auditAction, action, deviceId, impact = null, sessionId = null, runId = null, requestId = null,
    actionAliases = [], impactAliases = [],
    // DOT-007 P0：已登记会话必须携带其登记时的完整访问绑定（项目+revision+完整引用指纹）。
    record = null,
  }) {
    const authRequest = {
      action,
      impacts: impact === null ? [] : [impact],
      deviceId,
      aliases: actionAliases,
    };
    let auth = authorizeHostAction(ctx, authRequest);
    const accessFailure = (reason) => {
      const normalized = reason ?? 'binding-mismatch';
      recordAudit(ctx, auditAction, 'blocked', 'permission_denied', {
        reason: normalized,
        stage: 'authorize',
        deviceId,
        ...sessionId === null ? {} : { sessionId },
        ...runId === null ? {} : { runId },
        ...requestId === null ? {} : { requestId },
      });
      return {
        failure: debugEnvelopeError('permission_denied', `动作 ${action} 未通过 Host 自动授权判定`, {
          stage: 'authorize',
          executed: false,
          details: { reason: normalized, grantAction: action },
          next: 'verify the project token scope, session generation and target device; no human approval is available',
        }),
      };
    };
    if (auth.ok === true && typeof ctx.verifyLiveAuthorization === 'function') {
      const live = await ctx.verifyLiveAuthorization({
        action,
        impacts: impact === null ? [] : [impact],
        deviceId,
        contextAction: actionAliases.length > 0 ? actionAliases[0] : null,
        sessionId: null,
      });
      if (live?.ok !== true) {
        return { failure: debugEnvelopeError('permission_denied', `动作 ${action} 的活体审计或令牌核验失败`, {
          stage: 'authorize',
          executed: false,
          details: { reason: live?.reason ?? 'audit-unavailable', grantAction: action },
          next: 'verify the project token scope, session generation and target device; no human approval is available',
        }) };
      }
    }
    if (auth.ok === true && record !== null && record !== undefined && record.projectKey !== scope.projectKey) {
      return accessFailure('session-project-mismatch');
    }
    // DOT-007 P0 最终统一同步复核：所有可控 await 之后、返回 grant 之前重新检查
    // 令牌活体生命周期与项目/会话绑定；此处之后不再有 await。
    if (auth.ok === true) {
      const finalAuth = authorizeHostAction(ctx, authRequest);
      if (finalAuth.ok !== true) {
        const reason = finalAuth.reason ?? 'authorization-revoked';
        recordAudit(ctx, auditAction, 'blocked', 'permission_denied', {
          reason,
          stage: 'authorize',
          deviceId,
          ...sessionId === null ? {} : { sessionId },
          ...runId === null ? {} : { runId },
          ...requestId === null ? {} : { requestId },
        });
        return {
          failure: debugEnvelopeError('permission_denied', `动作 ${action} 在最终复核时未通过 Host 自动授权判定`, {
            stage: 'authorize',
            executed: false,
            details: {
              reason,
              grantAction: action,
              ...impact === null ? {} : { impact },
            },
            next: 'verify the project token scope, session generation and target device; no human approval is available',
          }),
        };
      }
      auth = finalAuth;
    }
    const grant = auth.ok ? auth.grant : null;
    const evaluation = auth.ok ? { ok: true, reason: 'grant-used' } : { ok: false, reason: auth.reason };
    const grantRef = textOf(params?.grantRef);
    const auditDetails = {
      ...sessionId === null ? {} : { sessionId },
      ...runId === null ? {} : { runId },
      deviceId,
      reason: evaluation.ok === true ? 'grant-used' : evaluation.reason,
      stage: 'authorize',
      ...requestId === null ? {} : { requestId },
      ...grantRef === null ? {} : { grantId: grantRef },
      grantResult: evaluation.ok === true ? 'used' : evaluation.reason,
    };
    if (evaluation.ok !== true) {
      recordAudit(ctx, auditAction, 'blocked', 'permission_denied', auditDetails);
      return {
        failure: debugEnvelopeError('permission_denied', `动作 ${action} 未通过 Host 自动授权判定`, {
          stage: 'authorize',
          executed: false,
          details: {
            reason: evaluation.reason,
            grantAction: action,
            ...impact === null ? {} : { impact },
            ...grantRef === null ? {} : { grantId: grantRef },
          },
          next: 'verify the project token scope, session generation and target device; no human approval is available',
        }),
      };
    }
    return { grant, auditDetails };
  }

  /** 成功动作的审计明细（grantRef 仅可选审计标签）。 */
  function grantUsed(grant, grantRef) {
    return {
      ...textOf(grantRef) === null ? {} : { grantId: textOf(grantRef) },
      grantResult: 'used',
    };
  }

  // item195 同一资源键规范：按探针 locator/路径 + 强身份生成跨角色共享键。
  function physicalPortKeysOfProbe(probe) {
    const raw = isPlainObject(probe) ? probe : {};
    const locator = textOf(raw.locator) ?? textOf(raw.path) ?? null;
    const path = textOf(raw.path) ?? locator;
    const keys = physicalPortResourceKeys({
      path,
      stableId: textOf(raw.stableId) ?? textOf(raw.pnpId),
      strongStableId: textOf(raw.pnpId) ?? textOf(raw.stableId),
      effectiveStableId: textOf(raw.serialNumber) ?? textOf(raw.serial) ?? textOf(raw.mac),
      catalogIdentity: {
        path: locator,
        stableId: textOf(raw.stableId) ?? null,
        pnpId: textOf(raw.pnpId) ?? null,
        serialNumber: textOf(raw.serialNumber) ?? textOf(raw.serial) ?? textOf(raw.mac) ?? null,
      },
    });
    // Windows 复合设备：同父 MI_00/MI_02 与父节点实例也纳入同一物理资源键集合，
    // 串口会话与调试会话对同一物理设备互斥。
    const ref = canonicalProbeRefOf(raw.probeRef);
    if (keys.length && ref?.startsWith('winusb:')) keys.push('probeRef:' + ref);
    for (const value of [raw.parentPnpId, raw.jtagInterfaceId, raw.serialInterfaceId]) {
      const text = textOf(value);
      if (text !== null) keys.push(`id:${text.toUpperCase()}`);
    }
    return [...new Set(keys)];
  }

  function probeIdentityFieldsOf(probe, profile = DEFAULT_TARGET_PROFILE) {
    const raw = isPlainObject(probe) ? probe : {};
    return {
      probeRef: canonicalProbeRefOf(raw.probeRef),
      kind: textOf(raw.kind),
      mac: probeMacOf(raw, profile),
      locator: canonicalPortPath(textOf(raw.locator)) ?? null,
      portGroup: probePortGroupOf(raw),
      serialNumber: (textOf(raw.serialNumber) ?? textOf(raw.serial))?.toUpperCase() ?? null,
      vendorId: textOf(raw.vendorId)?.toUpperCase() ?? null,
      productId: textOf(raw.productId)?.toUpperCase() ?? null,
      pnpId: textOf(raw.pnpId)?.toUpperCase() ?? null,
      parentPnpId: textOf(raw.parentPnpId)?.toUpperCase() ?? null,
      serialInterfaceId: textOf(raw.serialInterfaceId)?.toUpperCase() ?? null,
      jtagInterfaceId: textOf(raw.jtagInterfaceId)?.toUpperCase() ?? null,
      containerId: textOf(raw.containerId)?.toUpperCase() ?? null,
      parentContainerId: textOf(raw.parentContainerId)?.toUpperCase() ?? null,
      parentHubPnpId: textOf(raw.parentHubPnpId)?.toUpperCase() ?? null,
      stableId: textOf(raw.stableId)?.toUpperCase() ?? null,
    };
  }

  function probeIdentityChanged(before, after, profile = DEFAULT_TARGET_PROFILE) {
    return JSON.stringify(probeIdentityFieldsOf(before, profile)) !== JSON.stringify(probeIdentityFieldsOf(after, profile));
  }

  /** 可信调用方键：verified clientId 优先；root/global 令牌退回已验证 identity。 */
  function discoveryCallerKeyOf(ctx) {
    if (Number.isInteger(ctx?.clientId)) return `client:${ctx.clientId}`;
    const identity = identityOf(ctx);
    return `identity:${identity.kind}:${identity.actor}`;
  }

  /** Windows `usb-serial:` 端口引用按统一端口别名规则规范化；其他引用保持原语义。 */
  function canonicalProbeRefOf(value) {
    const text = textOf(value);
    if (text === null) return null;
    if (platform === 'win32' && /^usb-serial:/i.test(text)) {
      const portPath = canonicalPortPath(text.slice('usb-serial:'.length));
      return portPath === null ? null : `usb-serial:${portPath}`;
    }
    return text;
  }

  /** 已确认的稳定目标键：同一物理目标的路径重编号/别名或容器漂移仍关联原选择。 */
  function probeStableTargetKeyOf(probe, profile = DEFAULT_TARGET_PROFILE) {
    const mac = probeMacOf(probe, profile);
    return mac === null ? null : `mac:${mac}`;
  }

  /** 发现选择按 项目 + 可信调用方 + 稳定目标 隔离。 */
  function probeSelectionKeyOf(ctx, scope, targetKey) {
    return `${scope.projectKey}\u0000${discoveryCallerKeyOf(ctx)}\u0000${targetKey}`;
  }

  /**
   * 查找同一项目、同一可信调用方的既有发现选择：优先按稳定目标（MAC）关联，
   * 使 Windows 端口别名/路径变化和容器漂移不能丢失原身份约束；稳定目标无记录时
   * 再按规范化路径匹配同路径旧选择，防止相同路径换板后绕过复核。无匹配则保留首连行为。
   */
  function findSelectionInMap(map, ctx, scope, probe, { countStats = false, profile = DEFAULT_TARGET_PROFILE } = {}) {
    if (countStats) discoveryLookupStats.lookups += 1;
    const targetKey = probeStableTargetKeyOf(probe, profile);
    if (targetKey !== null) {
      const direct = map.get(probeSelectionKeyOf(ctx, scope, targetKey));
      if (direct !== undefined) return direct;
    }
    if (countStats) discoveryLookupStats.fallbackScans += 1;
    const current = probeIdentityFieldsOf(probe, profile);
    const prefix = `${scope.projectKey}\u0000${discoveryCallerKeyOf(ctx)}\u0000`;
    for (const [key, fields] of map) {
      if (countStats) discoveryLookupStats.scannedEntries += 1;
      if (!key.startsWith(prefix)) continue;
      const storedRef = canonicalProbeRefOf(fields?.probeRef);
      const storedLocator = canonicalPortPath(textOf(fields?.locator));
      if (current.probeRef !== null && storedRef === current.probeRef) return fields;
      if (current.locator !== null && storedLocator === current.locator) return fields;
    }
    return null;
  }

  function findDiscoveredProbeSelection(ctx, scope, probe, profile = DEFAULT_TARGET_PROFILE) {
    const active = findSelectionInMap(discoveredProbeIdentities, ctx, scope, probe, { countStats: true, profile });
    if (active !== null) return active;
    // 缺席失效仅把发起调用方的快照移入墓碑；仍用原身份复核 container/身份变化，直到重发现。
    if (invalidatedProbeIdentities.size === 0) return null;
    return findSelectionInMap(invalidatedProbeIdentities, ctx, scope, probe, { profile });
  }

  /**
   * ADV-002 返修：系统枚举确认目标缺席后，只失效发起调用方自己的目标/端口选择键；
   * 原身份快照移入失效约束墓碑，同项目其他调用方完全不受影响，且失效后陈旧身份
   * （container/身份变化）仍由 probe-identity-changed 拒绝，直到该调用方重新发现。
   */
  function invalidateProbeSelectionForAbsence(ctx, scope, { mac = null, probeRef = null, locator = null } = {}) {
    const normalizedMac = typeof mac === 'string' && MAC_PATTERN.test(mac) ? mac.toUpperCase() : null;
    const normalizedRef = canonicalProbeRefOf(probeRef);
    const normalizedLocator = canonicalPortPath(textOf(locator))
      ?? (normalizedRef !== null && /^usb-serial:/i.test(normalizedRef)
        ? canonicalPortPath(normalizedRef.slice('usb-serial:'.length))
        : null);
    if (normalizedMac === null && normalizedRef === null && normalizedLocator === null) return 0;
    const callerPrefix = `${scope.projectKey}\u0000${discoveryCallerKeyOf(ctx)}\u0000`;
    let removed = 0;
    for (const [key, fields] of [...discoveredProbeIdentities.entries()]) {
      if (!key.startsWith(callerPrefix)) continue;
      const matchesMac = normalizedMac !== null && probeMacOf(fields) === normalizedMac;
      const matchesRef = normalizedRef !== null && canonicalProbeRefOf(fields?.probeRef) === normalizedRef;
      const matchesLocator = normalizedLocator !== null
        && canonicalPortPath(textOf(fields?.locator)) === normalizedLocator;
      if (matchesMac || matchesRef || matchesLocator) {
        invalidatedProbeIdentities.set(key, fields);
        discoveredProbeIdentities.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async function checkClaimIdentity(scope, target, probe) {
    try {
      const result = await claimStore.checkProbeIdentity({
        projectKey: scope.projectKey,
        deviceId: target.deviceId,
        probe,
        at: now(),
      });
      if (result?.ok !== true) {
        return {
          failure: debugEnvelopeError('permission_denied', '探针绑定的稳定设备身份已变化，旧认领保持不动并按新设备对象处理', {
            stage: 'authorize',
            executed: false,
            details: {
              reason: result?.reason ?? 'identity-changed',
              previousDeviceId: result?.previousDeviceId ?? null,
              deviceId: result?.deviceId ?? target.deviceId,
              newObject: true,
              observed: result?.observed === true,
              pending: result?.pending === true,
            },
          }),
        };
      }
      return { ok: true, claim: result?.claim ?? null };
    } catch (error) {
      return {
        failure: debugEnvelopeError('permission_denied', '设备认领存储不可用，拒绝在未确认归属前提交驱动', {
          stage: 'authorize',
          executed: false,
          details: { reason: error?.details?.reason ?? 'device-claim-unavailable' },
        }),
      };
    }
  }

  function acquirePhysicalPortLock(reservation, probe) {
    const keys = physicalPortKeysOfProbe(probe);
    if (keys.length === 0) return { ok: false, reason: 'port-identity-unavailable' };
    const ownerId = reservation.id;
    const token = sharedPortLock.acquire(keys, { ownerId, projectKey: reservation.projectKey });
    if (token === null) return { ok: false, reason: PHYSICAL_PORT_BUSY_REASON };
    const lock = { ownerId, token, keys };
    reservation.physicalLock = lock;
    debugPhysicalLocks.set(ownerId, lock);
    return { ok: true, lock };
  }

  /**
   * 最终提交前确保本次预占的共享物理锁覆盖所有新枚举物理键。
   * 早期锁（launch/attach 烧录/读取间隙）可能只覆盖首次枚举路径；复枚举迁移到
   * 新路径时必须原子扩锁，新键被他人占用则拒绝（外层 finally 释放原预占与旧锁）。
   */
  function ensurePhysicalPortLockCovers(reservation, probe) {
    const keys = physicalPortKeysOfProbe(probe);
    if (keys.length === 0) return { ok: false, reason: 'port-identity-unavailable' };
    const existing = reservation.physicalLock;
    if (existing === undefined || existing === null) {
      return acquirePhysicalPortLock(reservation, probe);
    }
    const missing = keys.filter((key) => !existing.keys.includes(key));
    if (missing.length === 0) return { ok: true, lock: existing };
    if (typeof sharedPortLock.extend !== 'function') {
      return { ok: false, reason: PHYSICAL_PORT_BUSY_REASON };
    }
    const extended = sharedPortLock.extend(existing.ownerId, existing.token, keys);
    if (!extended) return { ok: false, reason: PHYSICAL_PORT_BUSY_REASON };
    existing.keys = [...new Set([...existing.keys, ...keys])];
    debugPhysicalLocks.set(existing.ownerId, existing);
    return { ok: true, lock: existing };
  }

  function releasePhysicalPortLock(lock) {
    if (lock === null || lock === undefined) return false;
    const released = sharedPortLock.release(lock.ownerId, lock.token);
    if (released) debugPhysicalLocks.delete(lock.ownerId);
    return released;
  }

  function physicalPortBusyFailure() {
    return debugEnvelopeError('busy', '物理端口/探针已被其他会话占用；不同物理资源可并发', {
      stage: 'preflight',
      executed: false,
      retryable: true,
      details: { reason: PHYSICAL_PORT_BUSY_REASON, resource: 'physical-port' },
    });
  }

  // 跨会话互斥按实际物理资源（目标 deviceId / 探针 probeRef / probeSerial / probeLocator /
  // 独立控制端口组 portGroup）：同一物理资源只允许一个调试实例，不同资源可并行。
  function resourceKeysOf({ deviceId = null, probeRef = null, probeSerial = null, probeLocator = null, portGroup = null }) {
    const keys = [];
    if (typeof deviceId === 'string' && deviceId !== '') keys.push(`device:${deviceId.toUpperCase()}`);
    const canonicalRef = canonicalProbeRefOf(probeRef) ?? probeRef;
    if (typeof canonicalRef === 'string' && canonicalRef !== '') keys.push(`probeRef:${canonicalRef}`);
    if (typeof probeSerial === 'string' && probeSerial !== '') keys.push(`probeSerial:${probeSerial.toUpperCase()}`);
    const canonicalLocator = canonicalPortPath(probeLocator) ?? probeLocator;
    if (typeof canonicalLocator === 'string' && canonicalLocator !== '') keys.push(`probeLocator:${canonicalLocator}`);
    if (typeof portGroup === 'string' && portGroup !== '') keys.push(`portGroup:${portGroup.toUpperCase()}`);
    return keys;
  }

  // 独立端口组来自探针实际所在的端口/定位器（可显式给出 portGroup/portGroupRef），
  // 缺省以探针 locator/serial 作为独立控制端口组键；同组互斥，不同组可并行。
  function probePortGroupOf(probe) {
    if (!isPlainObject(probe)) return null;
    for (const key of ['portGroup', 'portGroupRef', 'portGroupId', 'portGroupKey']) {
      const value = textOf(probe[key]);
      if (value !== null) return canonicalPortPath(value) ?? value.toUpperCase();
    }
    for (const key of ['locator', 'serialNumber', 'mac']) {
      const value = textOf(probe[key]);
      if (value !== null) return canonicalPortPath(value) ?? value.toUpperCase();
    }
    return null;
  }

  function reservationCounts() {
    let activeCount = 0;
    let openingCount = 0;
    let unknownCount = 0;
    for (const reservation of reservations.values()) {
      if (reservation.state === 'active') activeCount += 1;
      else if (reservation.state === 'opening') openingCount += 1;
      else if (reservation.state === 'unknown') unknownCount += 1;
    }
    return { total: reservations.size, active: activeCount, opening: openingCount, unknown: unknownCount };
  }

  function activeResourceConflict(keys, ignoreReservationId = null) {
    for (const reservation of reservations.values()) {
      if (reservation.id === ignoreReservationId) continue;
      const conflictKey = keys.find((key) => reservation.keys.has(key));
      if (conflictKey === undefined) continue;
      const base = {
        resource: conflictKey,
        reservationId: reservation.id,
        requestId: reservation.requestId,
        projectKey: reservation.projectKey,
      };
      if (reservation.state === 'opening') return { ...base, scope: 'open-in-flight' };
      if (reservation.state === 'unknown') {
        return { ...base, scope: 'unknown', sessionId: reservation.sessionId, retainReason: reservation.retainReason };
      }
      return { ...base, scope: 'session', sessionId: reservation.sessionId, closing: reservation.record?.closing === true };
    }
    return null;
  }

  function busyPhysicalResource(conflict, keys, requesterProjectKey = undefined) {
    // PR-1b 纵深防线：若冲突预占关联的会话正处于活跃人工接管，直接报接管冲突而非普通 resource-in-use。
    const conflictRecord = conflict?.reservationId ? reservations.get(conflict.reservationId)?.record ?? null : null;
    if (conflictRecord !== null && activeTakeoverOf(conflictRecord) !== null) {
      const details = takeoverConflictDetailsForRecord(conflictRecord, requesterProjectKey);
      return debugEnvelopeError('busy', '物理设备正处于人工调试接管状态，拒绝新开调试会话', {
        stage: 'authorize',
        executed: false,
        retryable: false,
        ...(details.crossProject ? {} : { reference: conflictRecord.session.sessionId }),
        details,
        next: 'wait for the human operator to return control',
      });
    }
    const resource = conflict?.resource ?? keys[0] ?? null;
    const portGroupConflict = typeof resource === 'string' && resource.startsWith('portGroup:');
    const reason = conflict?.scope === 'open-in-flight' ? 'open-in-flight'
      : conflict?.scope === 'unknown' ? 'resource-unknown'
        : portGroupConflict ? 'port-group-in-use' : 'resource-in-use';
    const crossProject = typeof requesterProjectKey === 'string' && requesterProjectKey !== ''
      && typeof conflict?.projectKey === 'string' && conflict.projectKey !== ''
      && conflict.projectKey !== requesterProjectKey;
    return debugEnvelopeError('busy', portGroupConflict
      ? '同一独立控制端口组已有调试会话或在途 open；不同端口组可并发'
      : '同一物理目标/探针已有调试会话或在途 open；不同物理资源可并发', {
      stage: 'preflight',
      executed: false,
      retryable: conflict?.scope !== 'unknown',
      ...(crossProject ? {} : { reference: conflict?.sessionId ?? null }),
      details: {
        reason,
        resource,
        ...(!crossProject && conflict?.requestId ? { requestId: conflict.requestId } : {}),
        ...(conflict?.scope === 'unknown' && !crossProject
          ? { retained: true, retainReason: conflict.retainReason ?? null }
          : conflict?.scope === 'unknown' ? { retained: true } : {}),
      },
    });
  }

  function capacityExhausted(resource, { limit, used, source, unknown = 0 }) {
    return debugEnvelopeError('busy', '调试并发资源不足；释放已有调试会话或资源后可重试', {
      stage: 'preflight',
      executed: false,
      retryable: true,
      details: {
        reason: 'resource-budget-exhausted',
        resource,
        limit,
        used,
        source,
        ...(unknown > 0 ? { unknown } : {}),
      },
    });
  }

  function reserveSession({ params, scope, target, initialKeys }) {
    // 同步检查互斥与预算并登记唯一预占：在首个 await 之前完成，活跃与在途按预占去重计数。
    const conflict = activeResourceConflict(initialKeys);
    if (conflict !== null) return { failure: busyPhysicalResource(conflict, initialKeys, scope.projectKey), conflict };
    const counts = reservationCounts();
    const sessionCap = admissionBudgets.sessionBudget;
    if (counts.total >= sessionCap.limit) {
      return { failure: capacityExhausted('host-session-budget', { limit: sessionCap.limit, used: counts.total, source: sessionCap.source, unknown: counts.unknown }) };
    }
    const portCap = admissionBudgets.portGroupBudget;
    if (counts.total >= portCap.limit) {
      return { failure: capacityExhausted('port-group-budget', { limit: portCap.limit, used: counts.total, source: portCap.source, unknown: counts.unknown }) };
    }
    const reservation = {
      id: `res-${++reservationSequence}`,
      requestId: textOf(params.requestId),
      projectKey: scope.projectKey,
      deviceId: target.deviceId,
      probeRef: textOf(params.probeRef),
      keys: new Set(initialKeys),
      state: 'opening',
      sessionId: null,
      record: null,
      createdAt: now(),
      retainReason: null,
      portGroup: null,
      probeSerial: null,
      probeLocator: null,
    };
    reservations.set(reservation.id, reservation);
    return { reservation };
  }

  function releaseReservation(reservation, reason = null) {
    if (reservation === null || reservation === undefined) return;
    if (reservations.get(reservation.id) === reservation) reservations.delete(reservation.id);
    // 只有确认释放占用（打开失败已清理/关闭成功）才释放共享物理端口锁；unknown 保留占用。
    if (reservation.physicalLock !== undefined && reservation.physicalLock !== null) {
      releasePhysicalPortLock(reservation.physicalLock);
      reservation.physicalLock = null;
    }
    reservation.releasedAt = now();
    reservation.releaseReason = reason;
  }

  function retainReservation(reservation, reason) {
    if (reservation === null || reservation === undefined) return;
    if (reservations.get(reservation.id) !== reservation) return;
    reservation.state = 'unknown';
    reservation.retainReason = reason ?? 'resource-unknown';
    reservation.retainedAt = now();
  }

  function reservationOfRecord(record) {
    if (record === null || record === undefined) return null;
    if (typeof record.reservationId === 'string') {
      const byId = reservations.get(record.reservationId);
      if (byId !== undefined) return byId;
    }
    for (const reservation of reservations.values()) {
      if (reservation.record === record) return reservation;
    }
    return null;
  }

  function markReservationActive(reservation, sessionId, record) {
    if (reservation === null || reservation === undefined) return;
    reservation.state = 'active';
    reservation.sessionId = sessionId;
    reservation.record = record;
    reservation.activatedAt = now();
  }

  // 提交前确认无副作用：没有构造适配器/调用 open，取消可如实报 not-executed。
  function preSubmitCleanupSummary() {
    return {
      attempted: false,
      closed: true,
      ok: true,
      isolated: false,
      timedOut: false,
      reason: null,
      noSideEffect: true,
      sessionState: null,
    };
  }

  // 提交后清理结果独立成账：done 时汇报真实执行事实，不能覆盖为一个布尔值。
  function cleanupSummaryOf(session, closed) {
    const ok = closed?.ok === true;
    const reason = ok
      ? null
      : (textOf(closed?.reason) ?? textOf(closed?.error?.code) ?? textOf(closed?.error?.message) ?? 'close-failed');
    return {
      attempted: true,
      closed: ok,
      ok,
      isolated: !ok,
      timedOut: !ok && reason === 'close-timeout',
      reason,
      noSideEffect: false,
      sessionState: typeof session?.state === 'string' ? session.state : null,
    };
  }

  // 启动失败回收：只有硬件关闭确认成功才归还预占；关闭失败/隔离/结果不明时保留占用，
  // 并把清理结论原样返回给调用方（不能丢弃 close 失败后继续报未执行/可重试）。
  async function closeFailedOpen(session, reservation, reason) {
    let closed = null;
    try {
      closed = await session.close({ reason });
    } catch (error) {
      closed = { ok: false, closed: false, isolated: true, reason: error?.message ?? 'close-threw' };
    }
    const cleanup = cleanupSummaryOf(session, closed);
    if (cleanup.ok === true) {
      releaseReservation(reservation, `open-failed:${reason}`);
    } else {
      retainReservation(reservation, `open-failed:${reason}:${cleanup.reason ?? 'close-not-ok'}`);
      if (reservation !== null && reservation !== undefined) {
        reservation.isolated = true;
        reservation.cleanup = cleanup;
      }
    }
    return cleanup;
  }

  function openCancellationRequested(ctx) {
    return ctx?.cancelRequested?.() === true || ctx?.signal?.aborted === true;
  }

  function cancelledOpenFailure(stage = 'preflight', cleanup = preSubmitCleanupSummary()) {
    return debugEnvelopeError('cancelled', '调试会话打开被调用方取消', {
      stage,
      executed: false,
      retryable: true,
      outcome: 'not-executed',
      driverSubmitted: false,
      isolated: false,
      restartRequired: false,
      cleanup,
      details: {
        reason: 'caller-cancelled',
        stage,
        executed: false,
        driverSubmitted: false,
        receiptOutcome: 'not-executed',
        cleanup,
      },
    });
  }

  function recordPreSubmitCancelled(ctx, params, target, stage = 'preflight') {
    const cleanup = preSubmitCleanupSummary();
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'cancelled', {
      reason: 'caller-cancelled',
      stage,
      requestId: params.requestId,
      deviceId: target?.deviceId,
      executed: false,
      driverSubmitted: false,
      receiptOutcome: 'not-executed',
      cleanupStatus: 'no-side-effect',
      cleanupClosed: true,
      cleanupReason: null,
      cleanupTimedOut: false,
      isolated: false,
      restartRequired: false,
    });
    return cancelledOpenFailure(stage, cleanup);
  }

  // 驱动 open 已实际提交后的取消：执行事实恒为 true，是否 unknown/隔离由清理结果决定。
  function postSubmitCancelledResult(cleanup, stage = 'connect') {
    const closed = cleanup?.ok === true;
    const isolated = !closed;
    const envelope = debugEnvelopeError(closed ? 'cancelled' : 'state_unknown', closed
      ? '调试会话打开在驱动提交后被调用方取消，清理已确认'
      : '调试会话打开在驱动提交后被调用方取消，清理未确认，资源已隔离', {
      stage,
      executed: true,
      retryable: false,
      outcome: closed ? 'cancelled' : 'unknown',
      next: closed
        ? 'the submitted open was cancelled and cleaned up; use a new requestId for a new session'
        : nextOf('state_unknown'),
      driverSubmitted: true,
      isolated,
      restartRequired: isolated,
      cleanup,
      details: {
        reason: 'caller-cancelled',
        stage,
        executed: true,
        driverSubmitted: true,
        receiptOutcome: closed ? 'cancelled' : 'unknown',
        cleanup,
        cleanupStatus: cleanup?.timedOut ? 'timed-out' : (closed ? 'closed' : 'failed'),
        cleanupClosed: closed,
        cleanupReason: cleanup?.reason ?? null,
        cleanupTimedOut: cleanup?.timedOut === true,
        isolated,
        restartRequired: isolated,
      },
    });
    return { ...envelope, retryable: false };
  }

  function recordPostSubmitCancelled(ctx, params, target, stage, cleanup) {
    const closed = cleanup?.ok === true;
    const isolated = !closed;
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'failed', 'cancelled', {
      reason: 'caller-cancelled',
      stage,
      requestId: params.requestId,
      deviceId: target?.deviceId,
      executed: true,
      driverSubmitted: true,
      receiptOutcome: closed ? 'cancelled' : 'unknown',
      cleanupStatus: cleanup?.timedOut ? 'timed-out' : (closed ? 'closed' : 'failed'),
      cleanupClosed: closed,
      cleanupReason: cleanup?.reason ?? null,
      cleanupTimedOut: cleanup?.timedOut === true,
      isolated,
      restartRequired: isolated,
    });
  }

  function submittedCleanupUnknownFailure(stage, cleanup, causeDetails = {}) {
    const envelope = debugEnvelopeError('state_unknown', '驱动已提交但清理未确认，资源继续占用并隔离', {
      stage,
      executed: true,
      retryable: false,
      outcome: 'unknown',
      next: nextOf('state_unknown'),
      driverSubmitted: true,
      isolated: true,
      restartRequired: true,
      cleanup,
      details: {
        ...causeDetails,
        reason: causeDetails.reason ?? 'open-cleanup-unconfirmed',
        cleanupReason: cleanup?.reason ?? null,
        driverSubmitted: true,
        receiptOutcome: 'unknown',
        cleanup,
        cleanupStatus: cleanup?.timedOut ? 'timed-out' : 'failed',
        cleanupClosed: false,
        cleanupTimedOut: cleanup?.timedOut === true,
        isolated: true,
        restartRequired: true,
      },
    });
    return { ...envelope, retryable: false };
  }

  // 非取消的提交后失败：清理确认成功时保留原业务错误但标记 executed=true；
  // 清理失败/超时/结果不明时统一升级为 unknown + 隔离（不可自动重试）。
  function adaptSubmittedOpenFailure(result, cleanup, stage, causeDetails = {}) {
    if (cleanup?.ok !== true) {
      return submittedCleanupUnknownFailure(stage, cleanup, {
        ...(isPlainObject(result?.error?.details) ? result.error.details : {}),
        ...causeDetails,
      });
    }
    const base = isPlainObject(result) ? result : {};
    const baseError = isPlainObject(base.error) ? base.error : {};
    const cancelled = baseError.code === 'cancelled';
    const outcome = typeof base.outcome === 'string' && base.outcome !== 'not-executed'
      ? base.outcome
      : (cancelled ? 'cancelled' : 'failed');
    return {
      ...base,
      executed: true,
      outcome,
      driverSubmitted: true,
      isolated: false,
      restartRequired: false,
      cleanup,
      ...cancelled ? { retryable: false } : {},
      error: {
        ...baseError,
        executed: true,
        ...cancelled ? { retryable: false } : {},
        details: {
          ...(isPlainObject(baseError.details) ? baseError.details : {}),
          driverSubmitted: true,
          receiptOutcome: cancelled ? 'cancelled' : (outcome === 'unknown' ? 'unknown' : 'failed'),
          cleanup,
          cleanupStatus: 'closed',
          cleanupClosed: true,
          cleanupReason: null,
          cleanupTimedOut: false,
          isolated: false,
          restartRequired: false,
          ...causeDetails,
        },
      },
    };
  }

  function recordSubmittedOpenFailure(ctx, params, target, stage, result, cleanup) {
    const closed = cleanup?.ok === true;
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'failed', result?.error?.code ?? 'state_unknown', {
      reason: result?.error?.details?.reason ?? 'open-failed',
      stage,
      requestId: params.requestId,
      deviceId: target?.deviceId,
      executed: true,
      driverSubmitted: true,
      receiptOutcome: closed ? (result?.outcome === 'cancelled' ? 'cancelled' : 'failed') : 'unknown',
      cleanupStatus: cleanup?.timedOut ? 'timed-out' : (closed ? 'closed' : 'failed'),
      cleanupClosed: closed,
      cleanupReason: cleanup?.reason ?? null,
      cleanupTimedOut: cleanup?.timedOut === true,
      isolated: !closed,
      restartRequired: !closed,
    });
  }

  async function actionLaunchAttach(ctx, params, scope, mode) {
    const contractInput = { ...params };
    delete contractInput.projectKey;
    delete contractInput.action;
    const normalized = normalizeDebugLaunchAttachRequest({ ...contractInput, mode });
    if (normalized.ok !== true) {
      return debugEnvelopeError(normalized.code ?? 'invalid_argument', normalized.message, {
        stage: normalized.reason === 'flash-request-invalid' ? 'preflight' : 'validate',
        executed: false,
        ...(normalized.next === undefined ? {} : { next: normalized.next }),
        details: {
          reason: normalized.reason,
          action: 'debug_session',
          ...(normalized.argument === undefined ? {} : { argument: normalized.argument }),
          ...(normalized.details === undefined ? {} : normalized.details),
        },
      });
    }
    if (!active) return disabledFailure(mode);
    const { mode: _mode, flash: _flash, ...normalizedOpen } = normalized.value;
    const { flash: _rawFlash, ...baseParams } = params;
    const openParams = { ...baseParams, ...normalizedOpen, action: mode };
    const state = {
      mode,
      plan: null,
      flashSummary: null,
      comparison: null,
      warnings: [],
    };
    return await idempotent({
      ctx,
      projectKey: scope.projectKey,
      targetKey: `device:${textOf(openParams.deviceRef) ?? 'unknown'}:probe:${textOf(openParams.probeRef) ?? 'unknown'}`,
      requestId: openParams.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_session,
      params: { action: mode, ...contractInput },
      run: async () => {
        // 先校验受控 ELF，再进入 openSession 预占/烧录/连接；同 requestId 重试命中幂等缓存。
        const preloaded = loadControlledElfForOpen(ctx, openParams, scope);
        if (preloaded.failure !== undefined) return preloaded.failure;
        const result = await openSession(ctx, openParams, scope, {
          launchAttach: {
            mode,
            normalized: normalized.value,
            preloadedElf: preloaded.loadedElf,
            state,
          },
        });
        return decorateLaunchAttachResult(result, mode, state);
      },
    });
  }

  async function actionLaunch(ctx, params, scope) {
    return await actionLaunchAttach(ctx, params, scope, 'launch');
  }

  async function actionAttach(ctx, params, scope) {
    return await actionLaunchAttach(ctx, params, scope, 'attach');
  }

  async function actionOpen(ctx, params, scope) {
    const problem = validateOpenParams(params);
    if (problem !== null) return problem;
    if (!active) return disabledFailure();
    // 幂等缓存必须在物理资源互斥之前命中：同一 requestId 重试拿回原会话，不同 requestId
    // 的并发 open 在 openSession 入口同步按物理资源（目标/探针）互斥。
    return await idempotent({
      ctx,
      projectKey: scope.projectKey,
      targetKey: `device:${textOf(params.deviceRef) ?? 'unknown'}:probe:${textOf(params.probeRef) ?? 'unknown'}`,
      requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_session,
      params: { action: 'open', ...params },
      run: () => openSession(ctx, params, scope),
    });
  }

  async function openSession(ctx, params, scope, internal = null) {
    const openTargetProfile = targetProfileOfParams(params);
    if (openTargetProfile === null) return unsupportedProfileFailure(params.profileRef);
    const target = parseDeviceRefOf(params.deviceRef, openTargetProfile);
    if (target === null) {
      return debugEnvelopeError('invalid_argument', `deviceRef 必须是 ${openTargetProfile.chip.deviceIdPrefix}:<${openTargetProfile.chip.deviceRefIdKind === 'mac' ? 'MAC' : 'serial'}>`, {
        stage: 'validate', executed: false,
        details: { reason: 'device-ref-invalid', deviceRef: params.deviceRef ?? null },
      });
    }
    if (openCancellationRequested(ctx)) return recordPreSubmitCancelled(ctx, params, target, 'preflight');
    const workspaceBinding = workspaceBindingAtOpen(params, scope);
    if (workspaceBinding.ok !== true) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'stale_session', {
        reason: workspaceBinding.failure.error.details?.reason ?? 'workspace-unavailable',
        stage: 'preflight', requestId: params.requestId, deviceId: target.deviceId,
      });
      return workspaceBinding.failure;
    }
    // PR-1b：先于资源预占检查设备级活跃接管冲突面（同设备/探针/工作区），明确报接管冲突并脱敏跨项目信息。
    const preOpenTakeover = debugOpenTakeoverRejection(ctx, scope, {
      requestId: params.requestId,
      deviceId: target.deviceId,
      probeRef: textOf(params.probeRef),
      workspaceDevSessionId: workspaceBinding.workspaceId,
    });
    if (preOpenTakeover !== null) return preOpenTakeover;
    // 启动前同步原子预占唯一资源（目标/探针/端口组）与 Host 资源预算名额：
    // 活跃与在途按唯一预占去重，同资源第二个 open（含并发）在 spawn 前拒绝。
    const initialKeys = resourceKeysOf({ deviceId: target.deviceId, probeRef: textOf(params.probeRef) });
    const admitted = reserveSession({ params, scope, target, initialKeys });
    if (admitted.failure !== undefined) {
      return admitted.conflict === undefined
        ? admitted.failure
        : await enrichBusyWithOffline(admitted.failure, { ctx, params, scope, target });
    }
    const reservation = admitted.reservation;
    if (openCancellationRequested(ctx)) {
      releaseReservation(reservation, 'cancelled-before-open');
      return recordPreSubmitCancelled(ctx, params, target, 'preflight');
    }
    try {
      return await openSessionReserved(ctx, params, scope, target, reservation, workspaceBinding, internal);
    } finally {
      if (reservation.state === 'opening') releaseReservation(reservation, 'open-finished');
    }
  }

  async function openSessionReserved(ctx, params, scope, target, reservation, workspaceBinding, internal = null) {
    const authorizeConnect = () => requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_session,
      action: 'connect', deviceId: target.deviceId, impact: 'control',
      actionAliases: ['open'], impactAliases: ['connect'], requestId: params.requestId,
    });
    if (openCancellationRequested(ctx)) return recordPreSubmitCancelled(ctx, params, target, 'preflight');
    const probeBinding = await resolveProbeBinding(ctx, params, scope, target, 'open-initial');
    if (probeBinding.failure !== undefined) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', probeBinding.failure.error.code, {
        reason: probeBinding.failure.error.details?.reason ?? 'probe-binding-failed',
        stage: probeBinding.failure.error.stage, requestId: params.requestId, deviceId: target.deviceId,
        grantId: params.grantRef,
      });
      return probeBinding.failure;
    }
    if (openCancellationRequested(ctx)) return recordPreSubmitCancelled(ctx, params, target, 'preflight');
    let probe = probeBinding.binding;
    let rawProbe = probe.rawProbe ?? probe;
    // PR #9：首次连接认领按项目+稳定设备身份建立/更新；换板身份变化返回结构化错误。
    // 认领不是授权门，授权已由 runRequest 的宿主连接/项目令牌与 requireGrant 活体核验决定。
    const initialIdentityCheck = await checkClaimIdentity(scope, target, rawProbe);
    if (initialIdentityCheck.failure !== undefined) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'permission_denied', {
        reason: initialIdentityCheck.failure.error.details?.reason ?? 'identity-changed',
        stage: 'authorize', requestId: params.requestId, deviceId: target.deviceId,
      });
      return initialIdentityCheck.failure;
    }
    // 枚举解析后拿到真实探针 serial/locator/portGroup，先复核设备级接管冲突面，再按完整物理资源键二次核验互斥，
    // 并把这些键并入本预占（同一预占只计一次名额）。
    const probeTakeover = debugOpenTakeoverRejection(ctx, scope, {
      requestId: params.requestId,
      deviceId: target.deviceId,
      probeRef: probe.probeRef,
      probeSerial: probe.mac,
      probeLocator: probe.locator,
      portGroup: probe.portGroup ?? null,
      physicalKeys: physicalPortKeysOfProbe(rawProbe),
      workspaceDevSessionId: workspaceBinding.workspaceId,
    });
    if (probeTakeover !== null) return probeTakeover;
    const fullKeys = resourceKeysOf({
      deviceId: target.deviceId, probeRef: probe.probeRef, probeSerial: probe.mac,
      probeLocator: probe.locator, portGroup: probe.portGroup ?? null,
    });
    const conflict = activeResourceConflict(fullKeys, reservation.id);
    if (conflict !== null) {
      return await enrichBusyWithOffline(busyPhysicalResource(conflict, fullKeys, scope.projectKey), { ctx, params, scope, target });
    }
    // 可用探针/独立端口组本身也是准入上限：枚举结果少于本次唯一预占总数时拒绝而非超卖。
    const bindingCounts = reservationCounts();
    if (Number.isInteger(probe.availableProbes) && probe.availableProbes > 0 && bindingCounts.total > probe.availableProbes) {
      return capacityExhausted('available-probes', {
        limit: probe.availableProbes, used: bindingCounts.total, source: 'probe-enumeration', unknown: bindingCounts.unknown,
      });
    }
    if (Number.isInteger(probe.availablePortGroups) && probe.availablePortGroups > 0 && bindingCounts.total > probe.availablePortGroups) {
      return capacityExhausted('available-port-groups', {
        limit: probe.availablePortGroups, used: bindingCounts.total, source: 'probe-enumeration', unknown: bindingCounts.unknown,
      });
    }
    for (const key of fullKeys) reservation.keys.add(key);
    reservation.portGroup = probe.portGroup ?? null;
    reservation.probeSerial = probe.mac;
    reservation.probeLocator = probe.locator;
    // S1：连接可能暂停或复位，必须在 spawn/连接/目标干预之前核对 connect 动作与 control 影响授权。
    let auth = await authorizeConnect();
    if (auth.failure !== undefined) return auth.failure;
    if (openCancellationRequested(ctx)) return recordPreSubmitCancelled(ctx, params, target, 'preflight');
    // ELF 只接受受控引用（配置表里的 key），不接任意路径；解析失败在连接前拒绝。
    let loadedElf = null;
    if (internal?.launchAttach !== undefined) {
      // launch/attach 已在预占前完成受控 ELF 校验；这里复用同一解析结果，避免二次读文件。
      loadedElf = internal.launchAttach.preloadedElf;
    } else {
      const elfLoaded = loadControlledElfForOpen(ctx, params, scope);
      if (elfLoaded.failure !== undefined) return elfLoaded.failure;
      loadedElf = elfLoaded.loadedElf;
    }
    if (internal?.launchAttach !== undefined) {
      // 烧录/读取板载固件期间先持有本次预占的物理端口锁，避免串口会话在间隙抢占同一设备；
      // 后续最终探针复核与调试打开复用这把锁，失败由 outer finally 的 releaseReservation 释放。
      const earlyPortLock = acquirePhysicalPortLock(reservation, rawProbe);
      if (earlyPortLock.ok !== true) {
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'busy', {
          reason: earlyPortLock.reason ?? PHYSICAL_PORT_BUSY_REASON,
          stage: 'preflight', requestId: params.requestId, deviceId: target.deviceId,
        });
        return physicalPortBusyFailure();
      }
      const prepared = await prepareLaunchAttachPreOpen({
        ctx,
        params,
        scope,
        target,
        probe,
        rawProbe,
        reservation,
        workspaceId: workspaceBinding.workspaceId ?? null,
        loadedElf,
        mode: internal.launchAttach.mode,
        normalized: internal.launchAttach.normalized,
        state: internal.launchAttach.state,
      });
      if (prepared.failure !== undefined) return prepared.failure;
    }
    if (openCancellationRequested(ctx)) return recordPreSubmitCancelled(ctx, params, target, 'preflight');
    // DOT-007 P0 最终 pre-driver 复核：所有可等待步骤之后重新枚举实际探针、按新鲜探针证据
    // 核对设备认领身份与项目令牌活体，再做一次不再有 await 的统一同步校验，然后才提交驱动。
    auth = await authorizeConnect();
    if (auth.failure !== undefined) return auth.failure;
    const freshProbeBinding = await resolveProbeBinding(ctx, params, scope, target, 'open-final');
    if (freshProbeBinding.failure !== undefined) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', freshProbeBinding.failure.error.code, {
        reason: freshProbeBinding.failure.error.details?.reason ?? 'probe-binding-failed',
        stage: freshProbeBinding.failure.error.stage, requestId: params.requestId, deviceId: target.deviceId,
        grantId: params.grantRef,
      });
      return freshProbeBinding.failure;
    }
    const finalProbe = freshProbeBinding.binding;
    const finalRawProbe = finalProbe.rawProbe ?? finalProbe;
    const finalIdentityCheck = await checkClaimIdentity(scope, target, finalRawProbe);
    if (finalIdentityCheck.failure !== undefined) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'permission_denied', {
        reason: finalIdentityCheck.failure.error.details?.reason ?? 'identity-changed',
        stage: 'authorize', requestId: params.requestId, deviceId: target.deviceId,
      });
      return finalIdentityCheck.failure;
    }
    // 新鲜枚举的完整物理资源键再次核验接管冲突面、互斥与容量，并并入同一预占。
    const finalTakeover = debugOpenTakeoverRejection(ctx, scope, {
      requestId: params.requestId,
      deviceId: target.deviceId,
      probeRef: finalProbe.probeRef,
      probeSerial: finalProbe.mac,
      probeLocator: finalProbe.locator,
      portGroup: finalProbe.portGroup ?? null,
      physicalKeys: physicalPortKeysOfProbe(finalRawProbe),
      workspaceDevSessionId: workspaceBinding.workspaceId,
    });
    if (finalTakeover !== null) return finalTakeover;
    const finalFullKeys = resourceKeysOf({
      deviceId: target.deviceId, probeRef: finalProbe.probeRef, probeSerial: finalProbe.mac,
      probeLocator: finalProbe.locator, portGroup: finalProbe.portGroup ?? null,
    });
    const finalConflict = activeResourceConflict(finalFullKeys, reservation.id);
    if (finalConflict !== null) {
      return await enrichBusyWithOffline(busyPhysicalResource(finalConflict, finalFullKeys, scope.projectKey), { ctx, params, scope, target });
    }
    const finalBindingCounts = reservationCounts();
    if (Number.isInteger(finalProbe.availableProbes) && finalProbe.availableProbes > 0
      && finalBindingCounts.total > finalProbe.availableProbes) {
      return capacityExhausted('available-probes', {
        limit: finalProbe.availableProbes, used: finalBindingCounts.total,
        source: 'probe-enumeration', unknown: finalBindingCounts.unknown,
      });
    }
    if (Number.isInteger(finalProbe.availablePortGroups) && finalProbe.availablePortGroups > 0
      && finalBindingCounts.total > finalProbe.availablePortGroups) {
      return capacityExhausted('available-port-groups', {
        limit: finalProbe.availablePortGroups, used: finalBindingCounts.total,
        source: 'probe-enumeration', unknown: finalBindingCounts.unknown,
      });
    }
    for (const key of finalFullKeys) reservation.keys.add(key);
    reservation.portGroup = finalProbe.portGroup ?? null;
    reservation.probeSerial = finalProbe.mac;
    reservation.probeLocator = finalProbe.locator;
    if (openCancellationRequested(ctx)) return recordPreSubmitCancelled(ctx, params, target, 'preflight');
    const workspaceProblem = workspaceBindingProblem(workspaceBinding, scope);
    if (workspaceProblem !== null) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'stale_session', {
        reason: workspaceProblem.error.details?.reason ?? 'workspace-generation-changed',
        stage: 'validate', requestId: params.requestId, deviceId: target.deviceId,
      });
      return workspaceProblem;
    }
    const portLock = ensurePhysicalPortLockCovers(reservation, finalRawProbe);
    if (portLock.ok !== true) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'busy', {
        reason: portLock.reason ?? PHYSICAL_PORT_BUSY_REASON,
        stage: 'preflight', requestId: params.requestId, deviceId: target.deviceId,
      });
      return physicalPortBusyFailure();
    }
    // ── 最终统一同步校验（此后到 session.execute 之间不得再引入任何 await）──
    const finalSyncAuth = authorizeHostAction(ctx, {
      action: 'connect', impacts: ['control'], deviceId: target.deviceId,
      aliases: ['open'],
    });
    if (finalSyncAuth.ok !== true) {
      const reason = finalSyncAuth.reason ?? 'authorization-revoked';
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'permission_denied', {
        reason, stage: 'authorize', requestId: params.requestId, deviceId: target.deviceId,
      });
      return debugEnvelopeError('permission_denied', '连接在最终统一复核时未通过 Host 自动授权判定', {
        stage: 'authorize',
        executed: false,
        details: { reason, grantAction: 'connect' },
        next: 'verify the project token scope, session generation and target device; no human approval is available',
      });
    }
    const openIdentityProfile = targetProfileOfParams(params) ?? DEFAULT_TARGET_PROFILE;
    if (probeIdentityChanged(probe.rawProbe ?? probe, finalRawProbe, openIdentityProfile)) {
      const reason = 'probe-identity-changed';
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'permission_denied', {
        reason, stage: 'authorize', requestId: params.requestId, deviceId: target.deviceId,
      });
      return debugEnvelopeError('permission_denied', '最终提交前新鲜枚举的探针物理身份已变化，拒绝构造驱动', {
        stage: 'authorize',
        executed: false,
        details: { reason, phase: 'open-final' },
      });
    }
    probe = finalProbe;
    rawProbe = finalRawProbe;
    const operationId = textOf(ctx?.operationId);
    let adapter;
    const toolPath = textOf(env?.SKYLIGHT_OPENOCD_PATH);
    const scriptsDir = textOf(env?.SKYLIGHT_OPENOCD_SCRIPTS)
      ?? (toolPath === null ? null : openOcdScriptsDirFor(toolPath));
    const adapterTargetProfile = targetProfileOfParams(params);
    if (adapterTargetProfile === null) return unsupportedProfileFailure(params.profileRef);
    const adapterProbeProfile = probeProfileForTargetProfile(adapterTargetProfile);
    const openPolicyAliases = resolveStm32U5AccessPolicyAliases({
      accessPolicy: params.accessPolicy,
      securityPolicy: params.securityPolicy,
    });
    if (openPolicyAliases.ok !== true) {
      return debugEnvelopeError(openPolicyAliases.error.code, openPolicyAliases.error.message, {
        stage: 'validate', executed: false,
        details: { ...(openPolicyAliases.error.details ?? {}), argument: 'accessPolicy' },
      });
    }
    const openAccessPolicy = openPolicyAliases.policy;
    if (openAccessPolicy !== null) {
      if (adapterTargetProfile.profileRef !== TARGET_PROFILE_STM32U5A5) {
        return debugEnvelopeError('invalid_argument', 'accessPolicy 仅支持 STM32U5A5 目标策略', {
          stage: 'validate', executed: false,
          details: { reason: 'access-policy-unsupported', argument: 'accessPolicy', profileRef: adapterTargetProfile.profileRef },
        });
      }
      const openPolicyCheck = validateStm32U5A5AccessPolicy(openAccessPolicy);
      if (openPolicyCheck.ok !== true) {
        return debugEnvelopeError(openPolicyCheck.error.code, openPolicyCheck.error.message, {
          stage: 'validate', executed: false,
          details: { ...(openPolicyCheck.error.details ?? {}), argument: 'accessPolicy' },
        });
      }
    }
    const rawProbeForAdapter = rawProbe ?? probe.rawProbe ?? probe;
    try {
      adapter = typeof adapterFactory === 'function'
        ? adapterFactory({
          env, now, scope,
          target: { ...target },
          // 保留绑定对象形状（probeRef/adapterSerial/rawProbe），同时显式提供顶层 rawProbe，
          // 避免注入包装丢失原始枚举描述符。
          probe: { ...probe, rawProbe: rawProbeForAdapter },
          rawProbe: rawProbeForAdapter,
          targetProfile: adapterTargetProfile,
          probeProfile: adapterProbeProfile,
          expectedSerial: probe.adapterSerial,
          adapterSerial: probe.adapterSerial,
          ...(openAccessPolicy === null ? {} : { accessPolicy: openAccessPolicy }),
        })
        : createOpenOcdDebugBackendAdapter({
          command: toolPath,
          prefixArgs: [],
          scriptsDir,
          targetProfile: adapterTargetProfile,
          probeProfile: adapterProbeProfile,
          probe: rawProbeForAdapter,
          env,
          now,
          requestTimeoutMs,
          expectedSerial: probe.adapterSerial,
          adapterSerial: probe.adapterSerial,
          ...(openAccessPolicy === null ? {} : { accessPolicy: openAccessPolicy }),
        });
    } catch (error) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'failed', 'unsupported', {
        reason: 'adapter-create-failed',
        stage: 'preflight',
        requestId: params.requestId,
      });
      return debugEnvelopeError('unsupported', `调试适配器创建失败：${error?.message ?? error}`, {
        stage: 'preflight',
        details: { reason: 'adapter-create-failed' },
      });
    }
    if (adapter === null || typeof adapter.request !== 'function' || typeof adapter.close !== 'function') {
      return debugEnvelopeError('unsupported', '调试适配器接口不完整', { stage: 'preflight', details: { reason: 'adapter-invalid' } });
    }
    let session;
    try {
      session = createDebugSession({
        sessionId: `dbg-${++sessionSequence}`,
        projectKey: scope.projectKey,
        deviceId: `pending:${++adapterSequence}`,
        source: DEBUG_OPENOCD_SOURCE,
        adapter,
        now,
        ...closeTimeoutMs === undefined ? {} : { closeTimeoutMs },
      });
    } catch (error) {
      await adapter.close().catch(() => {});
      return debugEnvelopeError('unsupported', `调试会话创建失败：${error?.message ?? error}`, {
        stage: 'preflight',
        details: { reason: 'session-create-failed' },
      });
    }
    // 并发取消：finish 类动作的外部取消只置 cancelRequested，不 abort ctx.signal；
    // 这里把取消意图转成驱动的局部 AbortSignal，并在取消后关闭硬件、归还预占。
    const openAbort = new AbortController();
    const onOuterAbort = () => openAbort.abort();
    if (ctx?.signal?.aborted === true) openAbort.abort();
    else ctx?.signal?.addEventListener?.('abort', onOuterAbort, { once: true });
    let cancelPoll = null;
    if (ctx?.cancelRequested?.() === true) openAbort.abort();
    else if (typeof ctx?.cancelRequested === 'function') {
      cancelPoll = setInterval(() => {
        if (ctx.cancelRequested?.() === true) openAbort.abort();
      }, 20);
      cancelPoll.unref?.();
    }
    let opened;
    try {
      opened = await session.execute({
        method: 'open',
        operationId,
        signal: openAbort.signal,
        timeoutMs: openTimeoutMs,
      });
    } finally {
      if (cancelPoll !== null) clearInterval(cancelPoll);
      ctx?.signal?.removeEventListener?.('abort', onOuterAbort);
    }
    if (openCancellationRequested(ctx) || openAbort.signal.aborted) {
      const cleanup = await closeFailedOpen(session, reservation, 'open-cancelled');
      recordPostSubmitCancelled(ctx, params, target, 'connect', cleanup);
      return postSubmitCancelledResult(cleanup, 'connect');
    }
    if (opened?.ok !== true) {
      const cleanup = await closeFailedOpen(session, reservation, 'open-failed');
      const mapped = mapFailure(opened, { stage: 'connect', executed: true, reference: operationId });
      // 保留适配器映射出的具体 reason（probe-not-found/tool-crashed/...），仅补充清理与提交事实。
      const failed = adaptSubmittedOpenFailure(mapped, cleanup, 'connect');
      recordSubmittedOpenFailure(ctx, params, target, 'connect', failed, cleanup);
      return failed;
    }
    const evidence = opened.value ?? {};
    const activeProfile = targetProfileOfParams(params);
    if (activeProfile === null) {
      await closeFailedOpen(session, reservation, 'open-cancelled');
      return unsupportedProfileFailure(params.profileRef);
    }
    const probeSerial = textOf(evidence.probeSerial ?? evidence.mac);
    const targetIdentityKind = activeProfile.chip?.deviceRefIdKind ?? 'mac';
    let deviceId = null;
    if (targetIdentityKind === 'serial') {
      const reportedTarget = textOf(evidence.targetDeviceId ?? evidence.deviceId);
      if (reportedTarget !== null) {
        const prefix = `${activeProfile.chip.deviceIdPrefix}:`;
        if (reportedTarget.toUpperCase().startsWith(prefix.toUpperCase())) {
          deviceId = `${activeProfile.chip.deviceIdPrefix}:${reportedTarget.slice(prefix.length).toUpperCase()}`;
        }
      }
    } else {
      const macIdentity = probeSerial?.toUpperCase() ?? null;
      deviceId = macIdentity === null ? null : `${activeProfile.chip.deviceIdPrefix}:${macIdentity}`;
    }
    const targetEvidenceValid = activeProfile.profileRef !== TARGET_PROFILE_STM32U5A5
      || (textOf(evidence.chip) === TARGET_PROFILE_STM32U5A5
        && isPlainObject(evidence.identity)
        && /^[0-9A-F]{24}$/.test(String(evidence.identity.uid ?? ''))
        && isPlainObject(evidence.securityState)
        && textOf(evidence.identity.uid) === deviceId?.split(':')[1]);
    if (deviceId === null || evidence.cpu0Examined !== true || evidence.cpu0Reachable !== true || !targetEvidenceValid) {
      const cleanup = await closeFailedOpen(session, reservation, 'evidence-invalid');
      const failed = adaptSubmittedOpenFailure(debugEnvelopeError('state_unknown', 'OpenOCD 打开证据不完整，未建立会话', {
        stage: 'connect',
        executed: true,
        details: { reason: 'open-evidence-invalid' },
      }), cleanup, 'connect', { reason: 'open-evidence-invalid' });
      recordSubmittedOpenFailure(ctx, params, target, 'connect', failed, cleanup);
      return failed;
    }
    const expectedDevice = target.deviceId;
    const probeSerialMatches = probeSerial !== null && probeSerial.toUpperCase() === String(probe.mac).toUpperCase();
    const expectedDeviceMatches = expectedDevice.toUpperCase() === deviceId.toUpperCase();
    const expectedSerialMatches = expectedDeviceMatches && probeSerialMatches;
    if (!expectedSerialMatches) {
      const cleanup = await closeFailedOpen(session, reservation, 'device-mismatch');
      const mismatchReason = probeSerialMatches ? 'device-mismatch' : 'probe-serial-mismatch';
      const failed = adaptSubmittedOpenFailure(debugEnvelopeError('permission_denied', `打开到的设备 ${deviceId} 与预绑定 deviceRef/probeRef 不一致`, {
        stage: 'connect',
        executed: true,
        details: {
          reason: mismatchReason,
          expected: expectedDevice, actual: deviceId, expectedSerial: probe.mac, actualSerial: probeSerial,
        },
      }), cleanup, 'connect', { reason: mismatchReason });
      recordSubmittedOpenFailure(ctx, params, target, 'connect', failed, cleanup);
      return failed;
    }
    const targetToken = deviceId.slice(activeProfile.chip.deviceIdPrefix.length + 1).toUpperCase();
    let registered;
    try {
      registered = await registerDevice(scope, evidence, deviceId, probe, rawProbe, activeProfile);
    } catch (error) {
      const cleanup = await closeFailedOpen(session, reservation, 'register-failed');
      const failed = adaptSubmittedOpenFailure(debugEnvelopeError('state_unknown', `设备登记失败：${error?.message ?? error}`, {
        stage: 'connect',
        executed: true,
        details: { reason: 'device-register-failed' },
      }), cleanup, 'connect', { reason: 'device-register-failed' });
      recordSubmittedOpenFailure(ctx, params, target, 'connect', failed, cleanup);
      return failed;
    }
    if (registered.failure !== undefined) {
      const cleanup = await closeFailedOpen(session, reservation, 'binding-failed');
      const failed = adaptSubmittedOpenFailure(registered.failure, cleanup, 'connect');
      recordSubmittedOpenFailure(ctx, params, target, 'connect', failed, cleanup);
      return failed;
    }
    let run;
    try {
      run = devices.createRun({ scope, deviceId, bootEpoch: 0, startedAt: now(), now: now() });
    } catch (error) {
      const cleanup = await closeFailedOpen(session, reservation, 'run-create-failed');
      const failed = adaptSubmittedOpenFailure(debugEnvelopeError('state_unknown', `运行记录创建失败：${error?.message ?? error}`, {
        stage: 'connect',
        executed: true,
        details: { reason: 'run-create-failed' },
      }), cleanup, 'connect', { reason: 'run-create-failed' });
      recordSubmittedOpenFailure(ctx, params, target, 'connect', failed, cleanup);
      return failed;
    }
    const generation = nextGeneration(scope.projectKey, deviceId);
    const sessionId = session.sessionId;
    if (openCancellationRequested(ctx)) {
      const cleanup = await closeFailedOpen(session, reservation, 'open-cancelled');
      recordPostSubmitCancelled(ctx, params, target, 'connect', cleanup);
      return postSubmitCancelledResult(cleanup, 'connect');
    }
    const record = {
      reservationId: reservation.id,
      session,
      adapter,
      scope,
      projectKey: scope.projectKey,
      deviceId,
      targetProfileRef: activeProfile.profileRef,
      probeRef: probe.probeRef,
      probeSerial: probe.mac,
      probeLocator: probe.locator,
      physicalPortKeys: Object.freeze(physicalPortKeysOfProbe(rawProbe)),
      endpointId: registered.endpoint.endpointId,
      endpointGeneration: registered.endpoint.generation,
      // PR #9：首次连接认领的持久归属摘要，仅用于会话归属/时间线，不作授权判据。
      deviceClaim: registered.claim === null || registered.claim === undefined
        ? null
        : {
          claimSeq: registered.claim.claimSeq,
          stableIdentity: registered.claim.stableIdentity,
          firstClaimedAt: registered.claim.firstClaimedAt,
        },
      runId: run.runId,
      bootEpoch: 0,
      firmwareFingerprint: firmwareFingerprintOf(evidence),
      generation,
      closing: false,
      watchdogTimer: null,
      closePromise: null,
      closeOutcome: null,
      inFlight: null,
      inFlightLease: null,
      haltLease: null,
      openedAt: now(),
      observedAt: now(),
      link: {
        state: 'online',
        reason: null,
        source: DEBUG_OPENOCD_SOURCE,
        probeRef: probe.probeRef,
        probePresent: true,
        observedAt: now(),
      },
      evidence,
      owner: identityOf(ctx),
      // PR-B：前端人工主动接管。仅 root+shell 可写；与本会话 sessionId+generation 绑定，
      // 不替换原 owner（Agent 归属仍用于审计/观测），控制权由 takeover 表达。
      takeover: null,
      takeoverTemporaryBreakpoints: new Map(),
      takeoverTemporaryCreated: [],
      takeoverTemporaryRemoved: [],
      takeoverBreakpointSeq: 0,
      takeoverCleanupOwnership: null,
      onClose: params.onClose ?? 'leave',
      lastCores: {
        0: {
          core: 0,
          state: evidence.haltedDuringConnect === true ? 'halted' : 'unknown',
          source: DEBUG_OPENOCD_SOURCE,
          observedAt: now(),
          ...evidence.haltedDuringConnect === true ? {} : { reason: 'cpu-state-not-observed' },
        },
        1: {
          core: 1,
          state: 'unknown',
          source: DEBUG_OPENOCD_SOURCE,
          observedAt: now(),
          reason: evidenceReasonForCpu1(evidence),
        },
      },
      stop: evidence.haltedDuringConnect === true
        ? nextStop('connect_halt', 'host-connect', 0, { before: 'unknown', after: 'halted', haltedByUs: false })
        : null,
      requestId: params.requestId,
      elf: loadedElf,
      breakpoints: new Map(),
      watchpoints: new Map(),
      stopEvents: [],
      breakpointSeq: 0,
      watchpointSeq: 0,
      lastPc: evidence.haltedPc ?? null,
      lastAction: 'debug.session.open',
      lastPhase: 'succeeded',
      lastOperationId: operationId,
      lastAt: now(),
      // G4：debug Channel 与共享 SessionRegistry/DevSession 的关联身份。
      devSessionId: sessionId,
      workspaceDevSessionId: sessionId,
      targetWorkspaceId: typeof params.workspaceDevSessionId === 'string' && params.workspaceDevSessionId.trim() !== ''
        ? params.workspaceDevSessionId.trim()
        : null,
      channelId: `${sessionId}:${CHANNEL_ROLE.DEBUG}`,
      // N1：窗口只读投影的有界操作列表（内存副本，不新增日志/文件/轮询）。
      operationLog: [],
      operationSeq: 0,
    };
    const channelRegistration = registerDebugChannel(record);
    if (!channelRegistration.ok) {
      const cleanup = await closeFailedOpen(session, reservation, 'registry-rejected');
      completeRunSafe(record, 'failed');
      const failed = adaptSubmittedOpenFailure(debugEnvelopeError('state_unknown', `调试通道登记被拒绝：${channelRegistration.problem}`, {
        stage: 'connect',
        executed: true,
        details: { reason: 'channel-registration-rejected', sessionId, generation },
        next: 'check the shared DevSession/Channel registry for an identity conflict',
      }), cleanup, 'connect', { reason: 'channel-registration-rejected', sessionId, generation });
      recordSubmittedOpenFailure(ctx, params, target, 'connect', failed, cleanup);
      return failed;
    }
    try {
      openPersistentDebugRound(record);
    } catch (error) {
      unregisterDebugChannel(record.registryEntryId ?? `${sessionId}:${CHANNEL_ROLE.DEBUG}`);
      const cleanup = await closeFailedOpen(session, reservation, 'persistent-open-failed');
      completeRunSafe(record, 'failed');
      const failed = adaptSubmittedOpenFailure(debugEnvelopeError('state_unknown', `调试会话持久归属写入失败：${error?.message ?? error}`, {
        stage: 'connect',
        executed: true,
        details: {
          reason: 'persistent-open-failed',
          storageReason: error instanceof PersistentSessionError ? error.code : null,
          sessionId,
          generation,
        },
        next: 'check persistent session storage status; repair storage and retry open',
      }), cleanup, 'connect', { reason: 'persistent-open-failed', sessionId, generation });
      recordSubmittedOpenFailure(ctx, params, target, 'connect', failed, cleanup);
      return failed;
    }
    // G4：open 操作在登记成功后才拿到 devSessionId/channelId/generation/runId，回填 Operation 投影。
    if (typeof ctx?.recordBinding === 'function') {
      const channelId = channelRegistration.channelId ?? `${sessionId}:${CHANNEL_ROLE.DEBUG}`;
      ctx.recordBinding({
        devSessionId: sessionId,
        channelId,
        runId: record.runId,
        generation,
        resources: [`dev-session:${sessionId}`, `channel:${channelId}`, `action:${ctx.action ?? 'debug.session'}`],
      });
    }
    // `DebugSession` 在构造时绑定了占位 deviceId；会话摘要用会话自己的字段，记录用真实值。
    // 初始化 updateCore 只落核状态，不得抢在 session.opened 前发 session.state。
    record.eventHold = true;
    sessions.set(sessionId, record);
    markReservationActive(reservation, sessionId, record);
    observe(scope, deviceId, 'interface', 'online');
    observe(scope, deviceId, 'probe', 'available');
    observe(scope, deviceId, 'target', 'reachable');
    observe(scope, deviceId, 'firmware', 'unknown', { unavailableReason: 'image-unverified' });
    observe(scope, deviceId, 'occupancy', 'busy');
    updateCore(record, 0, record.lastCores[0].state, record.lastCores[0].reason === undefined ? {} : { reason: record.lastCores[0].reason });
    updateCore(record, 1, 'unknown', { reason: record.lastCores[1].reason });
    appendOperation(record, 'debug.session.open', 'succeeded', operationId, { open: true });
    record.eventHold = false;
    const openedObservation = debugSessionObservationOf(record);
    record.lastEventSignature = debugStateSignatureOf(record, openedObservation);
    publishEvent('session.opened', { session: debugEventProjectionOf(record, openedObservation) });
    startAdapterWatchdog(record);
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'succeeded', null, {
      sessionId,
      runId: run.runId,
      deviceId,
      requestId: params.requestId,
      reason: 'open',
      ...grantUsed(auth.grant, params.grantRef),
    });
    return debugEnvelopeOk({
      operationId,
      status: 'succeeded',
      session: sessionValue(record),
      probe: {
        probeRef: probe.probeRef,
        serial: probe.mac,
        locator: probe.locator,
        selectedBy: 'adapter-serial',
        verified: probeSerial !== null && probeSerial.toUpperCase() === String(probe.mac).toUpperCase(),
      },
      target: {
        mac: targetToken,
        ...(activeProfile.profileRef === TARGET_PROFILE_ESP32S3 ? {} : { serial: targetToken }),
        ...(activeProfile.profileRef === TARGET_PROFILE_STM32U5A5 ? {
          uid: targetToken,
          ...(isPlainObject(evidence.securityState) ? { security: { ...evidence.securityState } } : {}),
        } : {}),
        deviceId,
        endpointLocator: evidence.endpointLocator,
        targets: Array.isArray(evidence.targets) ? [...evidence.targets] : [],
        toolVersion: evidence.toolVersion ?? null,
        cpu0Reachable: true,
        cpu0Examined: true,
        cpu1Examination: evidence.cpu1Examination ?? 'unknown',
        ...isPlainObject(evidence.cpu1NotStartedHint)
          ? { cpu1NotStartedHint: { ...evidence.cpu1NotStartedHint } }
          : {},
        dualCoreClaim: false,
      },
      pauseImpact: {
        haltedDuringConnect: evidence.haltedDuringConnect === true,
        resetCause: evidence.resetCause ?? null,
        automaticResume: false,
        note: evidence.haltedDuringConnect === true
          ? 'target was halted during connect; original state unknown, so the service will not auto-resume'
          : 'no connect-time halt observed',
      },
      elf: loadedElf === null ? null : {
        ref: loadedElf.ref,
        sha256: loadedElf.sha256,
        size: loadedElf.size,
        machine: loadedElf.machine,
        buildId: loadedElf.buildId,
        symbolCount: loadedElf.symbolCount,
        match: loadedElf.match,
      },
      authorization: { scheme: 'project token + host action authorization' },
      capabilities: capabilityTable({ measured: true, record }),
      device: projectionOf(scope, deviceId),
      runtime: {
        pid: typeof adapter.stats === 'function' ? adapter.stats().pid ?? null : null,
        tclPort: typeof adapter.stats === 'function' ? adapter.stats().tclPort ?? null : null,
        source: DEBUG_OPENOCD_SOURCE,
      },
      source: 'real',
      simulated: false,
    });
  }

  async function registerDevice(scope, evidence, deviceId, probe, rawProbe, profile = DEFAULT_TARGET_PROFILE) {
    const identityPrefix = profile.chip.deviceIdPrefix;
    const probeSerialRaw = textOf(evidence.probeSerial ?? evidence.mac);
    const probeSerial = probeSerialRaw?.toUpperCase() ?? null;
    const targetPattern = profile.profileRef === TARGET_PROFILE_ESP32S3
      ? MAC_PATTERN
      : (profile.chip.serialPattern instanceof RegExp ? profile.chip.serialPattern : null);
    // 探针序列号按探针 profile 校验（CMSIS-DAP v2 通用序列号），与 U5 目标 UID 规则分离。
    const probeSerialPattern = profile.profileRef === TARGET_PROFILE_ESP32S3
      ? MAC_PATTERN
      : (probeProfileForTargetProfile(profile)?.serialPattern instanceof RegExp
        ? probeProfileForTargetProfile(profile).serialPattern
        : null);
    const prefixWithColon = `${identityPrefix}:`;
    const targetToken = deviceId.toUpperCase().startsWith(prefixWithColon.toUpperCase())
      ? deviceId.slice(prefixWithColon.length).toUpperCase()
      : null;
    const mac = targetToken;
    if (targetToken === null || targetPattern === null || !targetPattern.test(targetToken)
      || deviceId !== `${identityPrefix}:${targetToken}`
      || probeSerial === null || probeSerialPattern === null || !probeSerialPattern.test(probeSerial)
      || probeSerial.toUpperCase() !== String(probe.mac).toUpperCase()) {
      return {
        failure: debugEnvelopeError('permission_denied', '打开证据的设备身份不完整，不能建立设备归属', {
          stage: 'connect',
          executed: true,
          details: {
            reason: 'identity-changed',
            expected: deviceId,
            actual: targetToken === null ? null : `${identityPrefix}:${targetToken}`,
          },
        }),
      };
    }
    let claimed;
    try {
      claimed = await claimStore.claimDevice({
        projectKey: scope.projectKey,
        deviceId,
        probe: rawProbe,
        evidence,
        at: now(),
      });
    } catch (error) {
      return {
        failure: debugEnvelopeError('state_unknown', `设备认领写入失败：${error?.message ?? error}`, {
          stage: 'connect',
          executed: true,
          details: { reason: error?.details?.reason ?? 'device-claim-failed' },
        }),
      };
    }
    if (claimed?.ok !== true) {
      return {
        failure: debugEnvelopeError('permission_denied', '设备稳定身份已变化，旧认领保持不动并按新对象处理', {
          stage: 'connect',
          executed: true,
          details: {
            reason: claimed?.reason ?? 'identity-changed',
            previousDeviceId: claimed?.previousDeviceId ?? null,
            deviceId,
            newObject: true,
          },
        }),
      };
    }
    let state;
    try {
      state = devices.deviceState({ scope, deviceId, now: now() });
    } catch (error) {
      if (error?.code !== 'device/not-found') {
        return {
          failure: debugEnvelopeError('permission_denied', `设备投影复核失败：${error?.message ?? error}`, {
            stage: 'connect',
            executed: true,
            details: { reason: 'binding-not-projected' },
          }),
        };
      }
      try {
        devices.addDevice({
          projectKey: scope.projectKey,
          deviceId,
          alias: `${profile.chip.model ?? profile.profileRef} ${mac}`,
          identityEvidence: [{
            kind: 'device-identity',
            value: mac,
            source: 'host:first-connect',
            observedAt: now(),
          }],
          createdAt: now(),
        });
        state = devices.deviceState({ scope, deviceId, now: now() });
      } catch (addError) {
        return {
          failure: debugEnvelopeError('permission_denied', `设备登记失败：${addError?.message ?? addError}`, {
            stage: 'connect',
            executed: true,
            details: { reason: 'device-register-failed' },
          }),
        };
      }
    }
    const identityMatches = Array.isArray(state.identityEvidence)
      && state.identityEvidence.some((item) => (item.kind === 'device-identity' || item.kind === 'board-id')
        && item.value === mac);
    if (!identityMatches) {
      return {
        failure: debugEnvelopeError('permission_denied', '设备身份与认领/投影证据不一致', {
          stage: 'connect',
          executed: true,
          details: { reason: 'identity-changed', deviceId },
        }),
      };
    }
    const endpointId = `claimed-probe:${deviceId}:${probe.probeRef}`;
    const endpoint = devices.observeEndpoint({
      projectKey: scope.projectKey,
      endpointId,
      kind: 'probe',
      locator: probe.locator,
      deviceId,
      bindingEvidence: [{
        kind: 'device-identity',
        value: mac,
        source: 'host:first-connect',
        observedAt: now(),
      }],
      present: true,
      observedAt: now(),
      source: 'host:first-connect',
    });
    if (endpoint === null || endpoint.binding !== 'confirmed') {
      return {
        failure: debugEnvelopeError('permission_denied', 'USB-JTAG 端点没有与设备身份形成确定绑定', {
          stage: 'connect',
          executed: true,
          details: {
            reason: 'binding-not-confirmed',
            deviceId,
            endpointId: endpoint?.endpointId ?? endpointId,
            binding: endpoint?.binding ?? 'missing',
          },
        }),
      };
    }
    // 控制权复核要求目标可达；先写三项已由本次 OpenOCD 证据确认的事实，再复核。
    observe(scope, deviceId, 'interface', 'online');
    observe(scope, deviceId, 'probe', 'available');
    observe(scope, deviceId, 'target', 'reachable');
    try {
      devices.requireControl({
        scope,
        deviceId,
        endpointId: endpoint.endpointId,
        expectedGeneration: endpoint.generation,
        now: now(),
      });
    } catch (error) {
      return {
        failure: debugEnvelopeError('stale_session', `控制权复核失败：${error?.message ?? error}`, {
          stage: 'connect',
          executed: true,
          details: { reason: 'control-failed' },
        }),
      };
    }
    return { endpoint, claim: claimed.claim };
  }

  async function actionState(ctx, params, scope) {
    const problem = fiveToolProblemOf('debug_session', { action: 'state', ...params });
    if (problem !== null) return problem;
    const found = recordOf(params, scope);
    if (found.failure !== undefined) return found.failure;
    const record = found.record;
    if (sessions.has(record.session.sessionId) === false) {
      return debugEnvelopeError('stale_session', '会话已关闭', {
        stage: 'validate',
        details: { reason: 'session-closed', sessionId: record.session.sessionId, closedAt: record.closedAt ?? null },
      });
    }
    const stateClosing = closingProblem(record);
    if (stateClosing !== null) return stateClosing;
    let refreshed = false;
    if (params.refresh === true) {
      if (!active) return disabledFailure();
      if (record.session.state !== 'open') {
        return debugEnvelopeError('stale_session', '会话不在 open 状态，不能刷新', { stage: 'validate', details: { reason: 'session-not-open' } });
      }
      // DOT-007 P0：refresh 会实际触达目标，先按当前令牌活体作用域同步复核；
      // 令牌撤销立即拒绝。state 刷新保持既有语义：不额外要求控制授权条目。
      if (typeof ctx?.liveAuthorize === 'function') {
        const live = ctx.liveAuthorize();
        if (live === null || live.scope?.level !== 'project' || live.scope.projectKey !== scope.projectKey) {
          recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'permission_denied', {
            reason: 'authorization-revoked', stage: 'authorize', deviceId: record.deviceId,
            sessionId: record.session.sessionId, runId: record.runId, requestId: textOf(ctx?.operationId),
          });
          return debugEnvelopeError('permission_denied', 'state 刷新在最终复核时未通过令牌活体核验', {
            stage: 'authorize', executed: false, details: { reason: 'authorization-revoked' },
          });
        }
      }
      // ADV-002 F1：刷新前先纳入系统枚举/PnP present 证据；设备不在时只报告离线事实，
      // 不调用适配器冒充当前读数，也不自动关闭会话/释放占用/夺取锁。
      const presence = await probePresenceEvidence(ctx, scope, {
        probeRef: record.probeRef ?? null,
        mac: record.probeSerial ?? null,
      });
      if (presence.offline === true) {
        const stateClosing = closingProblem(record);
        if (stateClosing !== null) return stateClosing;
        if (presence.identityChanged !== true) {
          invalidateProbeSelectionForAbsence(ctx, scope, {
            mac: record.probeSerial ?? null,
            probeRef: record.probeRef ?? null,
            locator: record.probeLocator ?? null,
          });
        }
        for (const core of [0, 1]) markCoreOffline(record, core, presence.reason, presence.observedAt);
        record.link = {
          state: 'offline',
          reason: presence.reason,
          source: 'system-enumeration',
          probeRef: record.probeRef ?? null,
          probePresent: false,
          enumerated: presence.enumeration?.matched ?? 0,
          observedAt: presence.observedAt,
          enumeration: presence.enumeration,
          ...identityDetailsOf(presence),
          ...(presence.target === null || presence.target === undefined ? {} : { target: presence.target }),
        };
        observe(record.scope, record.deviceId, 'interface', 'offline', { unavailableReason: presence.reason });
        observe(record.scope, record.deviceId, 'probe', 'absent', { unavailableReason: presence.reason });
        observe(record.scope, record.deviceId, 'target', 'absent', { unavailableReason: presence.reason });
        observe(record.scope, record.deviceId, 'cpu', 'unknown', { unavailableReason: presence.reason });
        refreshed = true;
      } else {
        // N5：state(refresh:true) 与 run 前的 state/targets 复核一样纳入 DebugSession 单在途、
        // 取消与计数统计；关闭并发时由 executeSessionCommand 的同步守卫拒绝，不产生孤儿请求。
        const reply = await executeCancellable(record, { method: 'state', operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs }, ctx);
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'observe', executed: true, reference: record.session.sessionId });
        const observedFirmware = firmwareFingerprintOf(reply.value);
        if (observedFirmware !== null) {
          if (record.firmwareFingerprint !== null && observedFirmware !== record.firmwareFingerprint) {
            try { rotateRun(record, 'firmware-change'); } catch { /* 运行切换失败不伪造新身份 */ }
          }
          record.firmwareFingerprint = observedFirmware;
        }
        const replyCores = Array.isArray(reply.value?.cores) ? reply.value.cores : [];
        const replyCore0 = replyCores.find((core) => core?.core === 0) ?? null;
        const replyCore1 = replyCores.find((core) => core?.core === 1) ?? null;
        // 原子迁移：先把 link 与双核一次性更新完，再在分支外统一同步 session.state；
        // 否则 updateCore 里的同步事件会按旧的 offline link 把刚恢复的核重新标回 stale。
        const holdBefore = record.eventHold === true;
        record.eventHold = true;
        try {
          if (replyCore0 !== null) {
            const before = record.lastCores?.[0]?.state ?? 'unknown';
            const freshPc = replyCore0.state === 'halted' && typeof replyCore0.pc === 'string' && replyCore0.pc !== ''
              ? replyCore0.pc
              : null;
            if (freshPc !== null) record.lastPc = freshPc;
            recordHaltTransition(record, {
              before, after: replyCore0.state, pc: freshPc, source: 'state',
            });
            updateCore(record, 0, replyCore0.state, replyCore0.state === 'unknown'
              ? { reason: replyCore0.reason ?? 'state-unknown' }
              : {});
          } else {
            // 设备已确认在线但缺少 CPU0 读数时也不保留离线归因；回到 unknown 待下次明确观测。
            updateCore(record, 0, 'unknown', { reason: 'state-unknown' });
          }
          // 在线恢复时统一重建两核观测对象，清除 stale/offlineObservedAt 等离线标记；
          // CPU1 仍只报 examination 事实，不保留过期 unplugged 归因。
          updateCore(record, 1, 'unknown', {
            reason: textOf(replyCore1?.reason) ?? evidenceReasonForCpu1(record.evidence),
          });
          observe(record.scope, record.deviceId, 'interface', 'online');
          observe(record.scope, record.deviceId, 'probe', 'available');
          observe(record.scope, record.deviceId, 'target', 'reachable');
          record.link = {
            state: 'online',
            reason: null,
            source: DEBUG_OPENOCD_SOURCE,
            probeRef: record.probeRef ?? null,
            probePresent: true,
            observedAt: now(),
          };
        } finally {
          record.eventHold = holdBefore;
        }
        refreshed = true;
      }
    }
    const observedAt = record.observedAt ?? record.openedAt;
    const linkEvidence = linkEvidenceOf(record);
    const link = linkEvidence ?? (isPlainObject(record.link)
      ? { ...record.link }
      : { state: 'online', reason: null, source: DEBUG_OPENOCD_SOURCE, probeRef: record.probeRef ?? null, probePresent: true, observedAt });
    const linkOffline = link.state === 'offline';
    const linkIdentityDetails = linkOffline && link.identityChanged === true
      ? identityDetailsOf({
        identityChanged: true,
        identityDetailsAuthorized: macAuthorizedForConnect(ctx, link.observedMac),
        observedMac: link.observedMac,
      })
      : {};
    const stale = linkOffline || now() - observedAt > 5_000;
    syncDebugStateEvent(record, { cause: refreshed ? 'state-refresh' : null });
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'succeeded', null, {
      sessionId: record.session.sessionId,
      runId: record.runId,
      deviceId: record.deviceId,
      reason: refreshed ? (linkOffline ? 'state-refresh-offline' : 'state-refresh') : 'state-cached',
    });
    return debugEnvelopeOk({
      action: 'state',
      session: sessionValue(record),
      observedAt,
      stale,
      reason: linkOffline ? link.reason : (stale ? 'cache-older-than-5s' : 'cache'),
      refreshed,
      probe: {
        endpointId: record.endpointId,
        generation: record.endpointGeneration,
        link: linkOffline ? 'offline' : 'online',
        ...(linkOffline ? { present: false, reason: link.reason } : {}),
      },
      link: {
        state: link.state,
        source: link.source ?? DEBUG_OPENOCD_SOURCE,
        reason: link.reason ?? null,
        probeRef: link.probeRef ?? record.probeRef ?? null,
        probePresent: linkOffline ? false : link.probePresent !== false,
        observedAt: link.observedAt ?? observedAt,
        ...(linkOffline ? {
          enumerated: link.enumerated ?? null,
          ...(link.enumeration === undefined ? {} : { enumeration: link.enumeration }),
          ...linkIdentityDetails,
          ...(link.target === undefined || link.target === null ? {} : { target: link.target }),
        } : {}),
      },
      target: {
        deviceId: record.deviceId,
        mac: record.evidence.mac,
        online: !linkOffline,
        cpu0Examined: true,
        cpu1Examination: record.evidence.cpu1Examination ?? 'unknown',
        dualCoreClaim: false,
      },
      cores: coresOf(record),
      stop: record.stop === null ? null : { ...record.stop, cores: { ...record.stop.cores } },
      stopEvents: (record.stopEvents ?? []).slice(-DEBUG_LIMITS.maxStopEvents).map((event) => ({ ...event })),
      resources: {
        occupancy: 'busy',
        pendingOperation: record.session.summary().command?.state === 'running' ? record.session.summary().command.operationId : null,
        snapshots: snapshots.size,
        traces: [...traces.values()].filter((trace) => trace.sessionId === record.session.sessionId && trace.state === 'running').length,
      },
      source: 'real',
      simulated: false,
    });
  }

  async function actionCapabilities(ctx, params, scope) {
    const problem = fiveToolProblemOf('debug_session', { action: 'capabilities', ...params });
    if (problem !== null) return problem;
    let record = null;
    if (params.devSessionId !== undefined) {
      const found = recordOf(params, scope);
      if (found.failure !== undefined) return found.failure;
      record = found.record;
      const profileFailure = targetProfileFailureOfRecord(record);
      if (profileFailure !== null) return profileFailure;
    }
    return debugEnvelopeOk(capabilityTable({ measured: record !== null, record }));
  }

  function stopTrace(trace, reason) {
    if (trace.state !== 'running') return trace.unsubscribeError ?? null;
    trace.state = 'stopped';
    trace.stopReason = reason;
    trace.stoppedAt = now();
    if (trace.timer !== null) {
      clearTimeout(trace.timer);
      trace.timer = null;
    }
    if (typeof trace.unsubscribe === 'function') {
      try {
        const result = trace.unsubscribe();
        if (typeof result === 'string' && result.trim() !== '') trace.unsubscribeError = result.trim();
        else if (result !== null && typeof result === 'object' && typeof result.message === 'string') trace.unsubscribeError = result.message;
      } catch (error) {
        trace.unsubscribeError = error?.message ?? 'unsubscribe-failed';
      }
      trace.unsubscribe = null;
    }
    trace.cleaning = typeof trace.unsubscribeError === 'string' && trace.unsubscribeError !== '';
    trace.cleanup = { ok: !trace.cleaning, unsubscribeError: trace.cleaning ? trace.unsubscribeError : null };
    if (trace.sourceKey !== null && sourceTraces.get(trace.sourceKey) === trace.traceId) {
      sourceTraces.delete(trace.sourceKey);
    }
    return trace.unsubscribeError ?? null;
  }

  async function actionClose(ctx, params, scope) {
    const problem = fiveToolProblemOf('debug_session', { action: 'close', ...params });
    if (problem !== null) return problem;
    const id = textOf(params.devSessionId);
    const record = sessions.get(id) ?? closedSessions.get(id) ?? null
      ?? [...sessions.values()].find((candidate) => candidate.workspaceDevSessionId === id) ?? null;
    if (record === null) return debugEnvelopeError('stale_session', `没有会话 ${id}`, { stage: 'validate', details: { reason: 'session-not-found' } });
    if (record.projectKey !== scope.projectKey) return debugEnvelopeError('permission_denied', '会话不属于当前项目', { stage: 'authorize', details: { reason: 'session-project-mismatch' } });
    if (params.generation !== undefined && params.generation !== record.generation) {
      return debugEnvelopeError('stale_session', '代次不匹配', { stage: 'validate', details: { reason: 'generation-mismatch' } });
    }
    // 并发 close：入口同步标 closing 并共享同一清理 Promise；所有调用得到同一份已核验结论。
    if (record.closePromise !== null && sessions.has(id)) return record.closePromise;
    if (sessions.has(id) === false) {
      retryPendingDebugPersistentClose(record, identityOf(ctx));
      if (record.closeOutcome !== null && record.closeOutcome !== undefined) {
        const prior = record.closeOutcome;
        if (prior.ok === true) {
          return debugEnvelopeOk({ ...prior.value, closed: true, alreadyClosed: true });
        }
        return {
          ...prior,
          alreadyClosed: true,
          error: { ...prior.error, details: { ...(prior.error?.details ?? {}), alreadyClosed: true } },
        };
      }
      if (record.session.state === 'isolated') {
        const summary = record.session.summary();
        return debugEnvelopeError('state_unknown', '会话处于隔离态，需要重启 Host 后才能继续', {
          stage: 'close',
          executed: true,
          reference: id,
          details: { reason: summary.closeReason ?? 'isolated', restartRequired: true },
          next: 'restart the Host; the debug process may still hold the probe',
          action: 'close',
          closed: false,
          alreadyClosed: true,
          isolated: true,
          session: sessionValue(record),
          finalCores: coresOf(record),
        });
      }
      return debugEnvelopeOk({
        action: 'close',
        closed: true,
        alreadyClosed: true,
        session: sessionValue(record),
        cleanup: { alreadyClosed: true },
        finalCores: coresOf(record),
        observedAt: record.observedAt ?? now(),
        source: 'real',
        simulated: false,
      });
    }
    record.closing = true;
    stopAdapterWatchdog(record);
    const pending = performClose(ctx, params, scope, record);
    record.closePromise = pending;
    return pending;
  }

  /** 业务 close 的单一实现：停止新命令→取消/等待在途采集与恢复→移除自有 bp/wp 并读回核验→释放→关进程→发布同一结论。 */
  async function performClose(ctx, params, scope, record) {
    stopAdapterWatchdog(record);
    const id = record.session.sessionId;
    const operationId = textOf(ctx?.operationId);
    const closeReason = textOf(params?.reason) ?? 'caller';
    const stoppedTraces = [];
    const cancelledExperiments = [];
    const cleanupErrors = [];
    for (const trace of traces.values()) {
      if (trace.sessionId === id) {
        const unsubscribeError = stopTrace(trace, 'session-close');
        stoppedTraces.push(trace.traceId);
        if (typeof unsubscribeError === 'string' && unsubscribeError !== '') {
          cleanupErrors.push({ kind: 'trace', traceId: trace.traceId, reason: unsubscribeError });
        }
      }
    }
    for (const experiment of experiments.values()) {
      if (experiment.sessionId === id) {
        cancelExperiment(experiment, 'session-close');
        cancelledExperiments.push(experiment.experimentId);
        if (experiment.cleanup?.ok === false) {
          cleanupErrors.push({
            kind: 'experiment',
            experimentId: experiment.experimentId,
            reason: experiment.cleanup.unsubscribeError ?? 'unsubscribe-failed',
          });
        }
      }
    }
    for (const plan of plans.values()) {
      if (plan.sessionId === id && (plan.state === 'planned' || plan.state === 'armed')) {
        plan.state = 'cancelled';
        plan.cancelledAt = now();
        if (!cancelledExperiments.includes(plan.planId)) cancelledExperiments.push(plan.planId);
      }
    }
    // 先取消并等待在途采集/恢复结束，保证恢复动作与进程仍存活时才移除自有断点。
    let inFlightTimeout = false;
    if (typeof record.session.cancelAndWait === 'function' && sessions.has(id)) {
      const drained = await record.session.cancelAndWait({
        reason: 'close',
        timeoutMs: Number.isInteger(closeTimeoutMs) ? closeTimeoutMs : 3000,
      });
      if (drained?.idle !== true) {
        inFlightTimeout = true;
        cleanupErrors.push({ kind: 'in-flight', reason: 'drain-timeout', operationId: drained?.operationId ?? null });
      }
    }
    // 移除本会话自己的断点/观察点并读回核验；不删除别人的硬件调试资源。
    const breakpointsRemoved = [];
    const takeoverBreakpointsRemoved = [];
    const watchpointsRemoved = [];
    for (const breakpoint of [...record.breakpoints.values()]) {
      let reply;
      try {
        reply = await executeSessionCommand(record, {
          method: 'breakpoint-remove', params: { address: breakpoint.address },
          operationId, signal: null, timeoutMs: requestTimeoutMs,
        }, { allowDuringClosing: true });
      } catch (error) {
        reply = { ok: false, error: { details: { reason: 'remove-threw', cause: error?.message ?? null } } };
      }
      if (reply?.ok === true && reply.value?.stillListed === false) {
        record.breakpoints.delete(breakpoint.handle);
        breakpointsRemoved.push(breakpoint.handle);
      } else {
        const reason = reply?.ok === true
          ? (reply.value?.stillListed === true ? 'breakpoint-still-listed' : 'breakpoint-verification-missing')
          : (reply?.error?.details?.reason ?? 'remove-failed');
        cleanupErrors.push({ kind: 'breakpoint', handle: breakpoint.handle, address: breakpoint.address, reason });
      }
    }
    // PR-1：接管期临时断点同样属于本会话资源；关闭时清理并核验，不留给后续会话/设备。
    for (const breakpoint of [...takeoverTempStateOf(record).active.values()]) {
      let reply;
      try {
        reply = await executeSessionCommand(record, {
          method: 'breakpoint-remove', params: { address: breakpoint.address },
          operationId, signal: null, timeoutMs: requestTimeoutMs,
        }, { allowDuringClosing: true });
      } catch (error) {
        reply = { ok: false, error: { details: { reason: 'remove-threw', cause: error?.message ?? null } } };
      }
      if (reply?.ok === true && reply.value?.stillListed === false) {
        record.takeoverTemporaryBreakpoints.delete(breakpoint.handle);
        takeoverBreakpointsRemoved.push(breakpoint.handle);
      } else {
        const reason = reply?.ok === true
          ? (reply.value?.stillListed === true ? 'breakpoint-still-listed' : 'breakpoint-verification-missing')
          : (reply?.error?.details?.reason ?? 'remove-failed');
        cleanupErrors.push({ kind: 'takeover-breakpoint', handle: breakpoint.handle, address: breakpoint.address, temporary: true, reason });
      }
    }
    for (const watchpoint of [...record.watchpoints.values()]) {
      let reply;
      try {
        reply = await executeSessionCommand(record, {
          method: 'watchpoint-remove', params: { address: watchpoint.address },
          operationId, signal: null, timeoutMs: requestTimeoutMs,
        }, { allowDuringClosing: true });
      } catch (error) {
        reply = { ok: false, error: { details: { reason: 'remove-threw', cause: error?.message ?? null } } };
      }
      if (reply?.ok === true && reply.value?.stillListed === false) {
        record.watchpoints.delete(watchpoint.handle);
        watchpointsRemoved.push(watchpoint.handle);
      } else {
        const reason = reply?.ok === true
          ? (reply.value?.stillListed === true ? 'watchpoint-still-listed' : 'watchpoint-verification-missing')
          : (reply?.error?.details?.reason ?? 'remove-failed');
        cleanupErrors.push({ kind: 'watchpoint', handle: watchpoint.handle, address: watchpoint.address, reason });
      }
    }
    // 手动暂停策略：只有预约定为 resume_if_host_paused、且本次停止确由 Host 采集造成、
    // 且原本运行、同一 stopId 时才恢复；用户手动 halt 一律保留。
    let manualPause = 'not_applicable';
    const stop = record.stop;
    const core0 = stop?.cores?.[0];
    if (core0 !== undefined && core0.after === 'halted') {
      const resumable = record.onClose === 'resume_if_host_paused'
        && stop.owner === 'host-capture'
        && core0.before === 'running'
        && core0.haltedByUs === true;
      if (resumable) {
        let reply;
        try {
          reply = await executeSessionCommand(record, {
            method: 'resume',
            operationId,
            signal: null,
            timeoutMs: requestTimeoutMs,
          }, { allowDuringClosing: true });
        } catch (error) {
          reply = { ok: false, error: { code: 'device/outcome-unknown', message: error?.message ?? 'resume-threw' } };
        }
        if (reply?.ok === true) {
          updateCore(record, 0, 'running');
          core0.after = 'running';
          manualPause = 'resumed';
        } else {
          updateCore(record, 0, 'unknown', { reason: 'resume-failed' });
          manualPause = 'resume_failed';
        }
      } else {
        manualPause = stop.owner === 'manual' ? 'left_halted_manual' : 'left_halted';
      }
    }
    // 清理核验动作（已取消等待、移除并读回、手动暂停策略）完成之后才 shutdown 进程。
    const closed = await record.session.close({ reason: closeReason });
    // DOT-005：只有驱动确认硬件关闭成功才归还预占；关闭失败/隔离/结果不明保留占用。
    const reservation = reservationOfRecord(record);
    if (reservation !== null) {
      if (closed?.ok === true) releaseReservation(reservation, 'session-closed');
      else retainReservation(reservation, `close-failed:${closed?.reason ?? 'close-not-ok'}`);
    }
    const adapterStats = typeof record.adapter.stats === 'function' ? record.adapter.stats() : {};
    const debugRegisterCleanupOk = cleanupErrors.length === 0;
    const finalStateUnknown = closed?.ok !== true || adapterStats.targetStateUnknown === true
      || manualPause === 'resume_failed' || record.lastRestore === 'unverified'
      || !debugRegisterCleanupOk || inFlightTimeout;
    if (finalStateUnknown) {
      updateCore(record, 0, 'unknown', { reason: closed?.ok === true ? (debugRegisterCleanupOk ? 'outcome-unknown' : 'cleanup-unverified') : (closed?.reason ?? 'close-failed') });
      observe(scope, record.deviceId, 'occupancy', 'unknown', { unavailableReason: closed?.ok === true ? (debugRegisterCleanupOk ? 'outcome-unknown' : 'cleanup-unverified') : (closed?.reason ?? 'close-failed') });
    } else {
      observe(scope, record.deviceId, 'occupancy', 'idle');
      if (record.lastCores?.[0]?.state !== 'halted') {
        observe(scope, record.deviceId, 'cpu', 'unknown', { unavailableReason: 'debug-closed' });
      }
    }
    clearTakeoverCleanupOwnership(record);
    record.closedAt = now();
    record.observedAt = now();
    record.closing = true;
    recordDebugPersistentClose(record, {
      reason: closed?.ok === true ? closeReason : `close-failed:${closed?.reason ?? 'unknown'}`,
      at: record.closedAt,
      operator: identityOf(ctx),
    });
    const repair = debugRegisterCleanupOk && closed?.ok === true ? null : {
      sessionId: id,
      sessionClosed: closed?.ok === true,
      pendingBreakpoints: [
        ...record.breakpoints.values(),
        ...takeoverTempStateOf(record).active.values(),
      ].map((item) => ({
        handle: item.handle,
        address: item.address,
        length: item.length,
        ...item.temporary === true ? { temporary: true } : {},
      })),
      pendingWatchpoints: [...record.watchpoints.values()].map((item) => ({ handle: item.handle, address: item.address, length: item.length, access: item.access })),
      errors: cleanupErrors,
      next: 'inspect the target state and repair owned hardware breakpoints/watchpoints by handle/address before retrying',
    };
    record.repair = repair;
    sessions.delete(id);
    record.lastEventSignature = null;
    closedSessions.set(id, record);
    publishEvent('session.closed', {
      id,
      closedAt: record.closedAt,
      devSessionId: record.devSessionId ?? id,
      channelId: record.channelId ?? `${id}:${CHANNEL_ROLE.DEBUG}`,
      ...(typeof record.projectKey === 'string' && record.projectKey !== '' ? { projectKey: record.projectKey } : {}),
    });
    while (closedSessions.size > DEBUG_LIMITS.closedSessionCacheSize) {
      const oldest = closedSessions.keys().next().value;
      closedSessions.delete(oldest);
    }
    completeRunSafe(record, finalStateUnknown ? 'unknown' : 'stopped');
    const cleanupValue = {
      tracesStopped: stoppedTraces,
      experimentsCancelled: cancelledExperiments,
      breakpointsRemoved,
      takeoverBreakpointsRemoved,
      watchpointsRemoved,
      debugRegisterCleanup: { ok: debugRegisterCleanupOk, errors: cleanupErrors, verified: debugRegisterCleanupOk },
      subscriptionsReleased: stoppedTraces.length,
      manualPause,
      inFlightDrained: !inFlightTimeout,
      adapterClosed: closed?.ok === true,
      runClosed: true,
    };
    if (closed?.ok === true) unregisterDebugChannel(record.registryEntryId ?? id);
    if (!debugRegisterCleanupOk) {
      // 进程即使已关，自有断点/观察点/订阅未核验清除也不能报成功；顶层明确并保留修复引用。
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'failed', 'state_unknown', {
        sessionId: id, runId: record.runId, deviceId: record.deviceId, reason: 'debug-register-cleanup-failed',
      });
      mark(record, 'debug.session.close', 'failed', operationId);
      const failureResult = debugEnvelopeError('state_unknown', `会话关闭但清理未完成核验（${cleanupErrors.length} 项）`, {
        stage: 'close', executed: true, reference: id,
        details: {
          reason: 'debug-register-cleanup-failed',
          cleanupErrors,
          repair,
          occupancy: 'unknown',
          finalStateUnknown: true,
          adapterClosed: closed?.ok === true,
        },
        next: 'inspect the target state and repair owned hardware breakpoints/watchpoints by handle/address',
        action: 'close',
        closed: closed?.ok === true,
        alreadyClosed: false,
        isolated: closed?.ok !== true,
        session: sessionValue(record),
        cleanup: cleanupValue,
        repair,
        finalCores: coresOf(record),
        finalStateUnknown: true,
        observedAt: now(),
        source: 'real',
        simulated: false,
      });
      record.closeOutcome = failureResult;
      return failureResult;
    }
    if (closed?.ok !== true) {
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'failed', 'state_unknown', {
        sessionId: id, runId: record.runId, deviceId: record.deviceId, reason: closed?.reason ?? 'close-failed',
      });
      mark(record, 'debug.session.close', 'failed', operationId);
      const failureResult = debugEnvelopeError('state_unknown', `会话关闭失败：${closed?.reason ?? 'close-failed'}`, {
        stage: 'close',
        executed: true,
        reference: id,
        details: {
          reason: closed?.reason ?? 'close-failed',
          restartRequired: true,
          occupancy: 'unknown',
          processes: Number.isInteger(adapterStats.processes) ? adapterStats.processes : null,
          cleanupErrors,
          repair,
        },
        next: 'restart the Host; the debug process may still hold the probe',
        action: 'close',
        closed: false,
        alreadyClosed: false,
        isolated: true,
        session: sessionValue(record),
        cleanup: cleanupValue,
        repair,
        finalCores: coresOf(record),
        finalStateUnknown: true,
        observedAt: now(),
        source: 'real',
        simulated: false,
      });
      record.closeOutcome = failureResult;
      return failureResult;
    }
    unregisterDebugChannel(record.registryEntryId ?? id);
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'succeeded', null, {
      sessionId: id,
      runId: record.runId,
      deviceId: record.deviceId,
      reason: 'close',
    });
    mark(record, 'debug.session.close', 'succeeded', operationId);
    const okResult = debugEnvelopeOk({
      action: 'close',
      closed: true,
      alreadyClosed: false,
      session: sessionValue(record),
      cleanup: cleanupValue,
      finalCores: coresOf(record),
      finalStateUnknown,
      observedAt: now(),
      restartRequired: closed.summary?.restartRequired === true,
      source: 'real',
      simulated: false,
    });
    record.closeOutcome = okResult;
    return okResult;
  }

  /* ───────────────────────── debug_inspect ───────────────────────── */

  function takeSnapshot(record, capture, stop, symbolData = {}) {
    const recordProfile = targetProfileOfRecord(record);
    if (recordProfile === null) return null;
    const id = `snap-${++snapshotSequence}`;
    const snapshot = freezeDeep({
      snapshotId: id,
      capturedAt: now(),
      expiresAt: now() + DEBUG_LIMITS.snapshotTtlMs,
      projectKey: record.projectKey,
      sessionId: record.session.sessionId,
      generation: record.generation,
      runId: record.runId,
      stopId: stop?.stopId ?? null,
      core: capture.core ?? 0,
      source: 'real',
      targetProfileRef: recordProfile.profileRef,
      toolVersion: record.evidence?.toolVersion ?? null,
      faultCapability: faultSnapshotCapabilityForProfile(recordProfile, record.evidence?.toolVersion ?? null),
      hardware: {
        deviceId: record.deviceId,
        endpointId: record.endpointId,
        target: textOf(record.evidence?.target)
          ?? (recordProfile.arch === 'arm-cortex-m'
            ? recordProfile.debugBackend?.targetName
            : 'esp32s3.cpu0'),
      },
      before: capture.before ?? null,
      after: capture.after ?? null,
      elf: record.elf === null || record.elf === undefined
        ? null
        : {
          ref: record.elf.ref,
          sha256: record.elf.sha256,
          size: record.elf.size,
          machine: record.elf.machine,
          buildId: record.elf.buildId,
          match: record.elf.match,
        },
      variables: Array.isArray(symbolData.variables) ? symbolData.variables.map((item) => ({ ...item })) : [],
      tasks: Array.isArray(symbolData.tasks) ? symbolData.tasks.map((item) => ({ ...item })) : [],
      capture: {
        registers: { ...(capture.capture?.registers ?? {}) },
        memory: Array.isArray(capture.capture?.memory)
          ? capture.capture.memory.map((block) => ({
            ...block,
            values: [...(block.values ?? [])],
            ...Array.isArray(block.bytes) ? { bytes: [...block.bytes] } : {},
          }))
          : [],
        stack: capture.capture?.stack ?? null,
        missing: Array.isArray(capture.capture?.missing) ? capture.capture.missing.map((item) => ({ ...item })) : [],
        budgetExhausted: capture.capture?.budgetExhausted === true,
        elapsedMs: capture.capture?.elapsedMs ?? null,
      },
      consistency: capture.consistency ?? { capturedWhileHalted: true, dmaOrOtherCoreMayWrite: true },
      captureStatus: capture.captureStatus ?? 'complete',
      completeness: capture.captureStatus === 'partial' ? 'partial' : capture.captureStatus === 'complete' ? 'complete' : 'failed',
    });
    snapshots.set(id, snapshot);
    while (snapshots.size > DEBUG_LIMITS.maxSnapshots) {
      const oldest = snapshots.keys().next().value;
      snapshots.delete(oldest);
    }
    return snapshot;
  }

  function snapshotProblem(snapshot, projectKey) {
    if (snapshot === null || snapshot === undefined) {
      return debugEnvelopeError('expired', '快照不存在或已被淘汰', { stage: 'validate', details: { reason: 'snapshot-not-found' } });
    }
    if (snapshot.projectKey !== projectKey) {
      return debugEnvelopeError('permission_denied', '快照不属于当前项目', { stage: 'authorize', details: { reason: 'snapshot-project-mismatch' } });
    }
    if (now() > snapshot.expiresAt) {
      return debugEnvelopeError('expired', '快照已过期', { stage: 'validate', details: { reason: 'snapshot-expired', snapshotId: snapshot.snapshotId } });
    }
    return null;
  }

  function hex32(value) {
    return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
  }

  /** 把 ELF 符号解析成有界内存读取；不证明与设备固件匹配时 metadata 明确标 unverified。 */
  function resolveSymbolRead(record, kind, { name = null, frame = 0 } = {}) {
    const profile = targetProfileOfRecord(record);
    if (profile === null) return { ok: false, reason: 'profile-unsupported', suggestion: 'session references an unknown target profile' };
    if (record?.elf === null || record?.elf === undefined) {
      return { ok: false, reason: 'elf-not-loaded', suggestion: 'open the session with a controlled elfRef before capturing variables/tasks' };
    }
    if (kind === 'variable') {
      const symbolName = textOf(name);
      if (symbolName === null) return { ok: false, reason: 'variable-name-required', suggestion: 'provide variable name' };
      if (frame !== 0) {
        return { ok: false, reason: 'frame-unwind-not-supported', suggestion: 'only frame 0 is supported; stack unwinding requires DWARF/CFI which is not captured' };
      }
      const symbol = record.elf.symbols.get(symbolName);
      if (symbol === undefined) {
        return { ok: false, reason: 'symbol-not-found', suggestion: `ELF ${record.elf.ref} has no symbol ${symbolName}` };
      }
      const size = symbol.size > 0 ? Math.min(symbol.size, 256) : 4;
      const length = Math.min(256, Math.max(4, Math.ceil(size / 4) * 4));
      const address = hex32(symbol.address);
      const problem = memoryRangeProblem(address, length, profile.memoryRegions);
      if (problem !== null) {
        return { ok: false, reason: 'unsafe-memory', detail: problem, suggestion: 'symbol address is outside the declared readable memory ranges' };
      }
      const symbolInfo = {
        name: symbol.name,
        address,
        size: symbol.size,
        type: symbol.type,
        elfRef: record.elf.ref,
        elfSha256: record.elf.sha256,
        match: record.elf.match,
      };
      return {
        ok: true,
        memory: { address, length },
        metadata: { kind: 'variable', name: symbolName, frame: 0, symbol: symbolInfo, address, size: symbol.size, length },
      };
    }
    if (kind === 'tasks') {
      const symbol = profile.chip.taskSymbolNames.map((name) => record.elf.symbols.get(name)).find((item) => item !== undefined);
      if (symbol === undefined) {
        return { ok: false, reason: 'symbol-not-found', suggestion: `ELF ${record.elf.ref} has no task symbol (${profile.chip.taskSymbolNames.join('/')})` };
      }
      // ESP32-S3 FreeRTOS 暴露 pxCurrentTCBs[portNUM_PROCESSORS]（8 字节，CPU0 在偏移 0）；
      // 单核固件可能只有 pxCurrentTCB（4 字节）。只取 CPU0 指针，不解 TCB 布局。
      const length = symbol.name === 'pxCurrentTCBs' ? 8 : 4;
      const address = hex32(symbol.address);
      const problem = memoryRangeProblem(address, length, profile.memoryRegions);
      if (problem !== null) {
        return { ok: false, reason: 'unsafe-memory', detail: problem, suggestion: 'task symbol address is outside declared readable memory ranges' };
      }
      const symbolInfo = {
        name: symbol.name,
        address,
        size: symbol.size,
        type: symbol.type,
        elfRef: record.elf.ref,
        elfSha256: record.elf.sha256,
        match: record.elf.match,
      };
      return {
        ok: true,
        memory: { address, length },
        metadata: {
          kind: 'tasks',
          symbol: symbolInfo,
          address,
          length,
          coreOffset: 0,
          note: 'minimal CPU0 current-TCB pointer capture; full FreeRTOS task list/TCB layout is not decoded',
        },
      };
    }
    return { ok: false, reason: 'item-kind-unsupported', suggestion: 'unsupported symbol item kind' };
  }

  /** 从内存块取小端字节；块必须完整覆盖请求长度，缺一个字节都不补读。 */
  function memoryBytesOf(block, address, length) {
    if (block === undefined || block === null) return null;
    const base = Number.parseInt(block.address.slice(2), 16);
    const wanted = Number.parseInt(address.slice(2), 16);
    if (wanted < base || wanted + length > base + block.length) return null;
    const offset = wanted - base;
    let bytes;
    if (Array.isArray(block.bytes) && block.bytes.length >= offset + length) {
      bytes = block.bytes.slice(offset, offset + length);
    } else if (Array.isArray(block.values)) {
      const all = [];
      for (const word of block.values) {
        const value = Number.parseInt(String(word).slice(2), 16);
        all.push(`0x${(value & 0xff).toString(16).padStart(2, '0')}`);
        all.push(`0x${((value >>> 8) & 0xff).toString(16).padStart(2, '0')}`);
        all.push(`0x${((value >>> 16) & 0xff).toString(16).padStart(2, '0')}`);
        all.push(`0x${((value >>> 24) & 0xff).toString(16).padStart(2, '0')}`);
      }
      if (all.length < offset + length) return null;
      bytes = all.slice(offset, offset + length);
    } else {
      return null;
    }
    return bytes;
  }

  function decodeLittleEndian(bytes, size) {
    const take = Math.min(size, bytes.length);
    let value = 0n;
    for (let index = take - 1; index >= 0; index -= 1) {
      value = (value << 8n) | BigInt(Number.parseInt(bytes[index].slice(2), 16));
    }
    return `0x${value.toString(16).padStart(take * 2, '0')}`;
  }

  function readVariableFromData(data, metadata, elfMeta) {
    const block = (data.memory ?? []).find((candidate) => candidate.address === metadata.address);
    const size = Math.max(1, Math.min(metadata.size > 0 ? metadata.size : 4, metadata.length));
    const bytes = memoryBytesOf(block, metadata.address, size);
    if (bytes === null) {
      return {
        kind: 'variable',
        core: 0,
        status: 'not_captured',
        name: metadata.name,
        frame: metadata.frame,
        symbol: metadata.symbol,
        symbolMatch: elfMeta?.match ?? metadata.symbol.match,
        suggestion: `capture include variable name:${metadata.name}`,
      };
    }
    return {
      kind: 'variable',
      core: 0,
      status: 'ok',
      name: metadata.name,
      frame: metadata.frame,
      address: metadata.address,
      size,
      endian: 'little',
      value: decodeLittleEndian(bytes, size),
      bytes,
      symbol: metadata.symbol,
      symbolMatch: elfMeta?.match ?? metadata.symbol.match,
    };
  }

  function readTasksFromData(data, metadata, elfMeta) {
    const block = (data.memory ?? []).find((candidate) => candidate.address === metadata.address);
    const bytes = memoryBytesOf(block, metadata.address, metadata.length ?? 4);
    if (bytes === null) {
      return {
        kind: 'tasks',
        core: 0,
        status: 'not_captured',
        symbol: metadata.symbol,
        symbolMatch: elfMeta?.match ?? metadata.symbol.match,
        suggestion: 'capture include tasks (requires ELF pxCurrentTCBs/pxCurrentTCB)',
      };
    }
    const pointerBytes = bytes.slice(metadata.coreOffset ?? 0, (metadata.coreOffset ?? 0) + 4);
    return {
      kind: 'tasks',
      core: 0,
      status: 'ok',
      currentTcbPointer: decodeLittleEndian(pointerBytes, 4),
      bytes,
      symbol: metadata.symbol,
      symbolMatch: elfMeta?.match ?? metadata.symbol.match,
      note: metadata.note,
    };
  }

  function normalizeItems(items, profile = DEFAULT_TARGET_PROFILE) {
    const registerSchema = profile.registerSchema;
    if (!Array.isArray(items) || items.length === 0) return { failure: debugEnvelopeError('invalid_argument', 'items 必须是非空数组', { stage: 'validate', details: { reason: 'items-required' } }) };
    if (items.length > DEBUG_LIMITS.maxItems) return { failure: debugEnvelopeError('invalid_argument', `items 最多 ${DEBUG_LIMITS.maxItems} 项`, { stage: 'validate', details: { reason: 'items-limit' } }) };
    const normalized = [];
    for (const item of items) {
      if (!isPlainObject(item) || typeof item.kind !== 'string') {
        return { failure: debugEnvelopeError('invalid_argument', '每个 item 必须是带 kind 的对象', { stage: 'validate', details: { reason: 'item-shape' } }) };
      }
      if (item.kind === 'registers' || item.kind === 'fault') {
        const names = item.kind === 'fault'
          ? [...registerSchema.faultRegisters]
          : (Array.isArray(item.names) ? item.names : []);
        if (names.length === 0 || names.length > DEBUG_LIMITS.maxRegistersPerItem) {
          return { failure: debugEnvelopeError('invalid_argument', '寄存器项需要 1–16 个 names', { stage: 'validate', details: { reason: 'register-names' } }) };
        }
        for (const name of names) {
          if (typeof name !== 'string' || !registerSchema.names.includes(name)) {
            return { failure: debugEnvelopeError('unsupported', `不支持的寄存器 ${String(name)}`, { stage: 'preflight', details: { reason: 'register-unsupported', name } }) };
          }
          if (registerSchema.hasSideEffect(name)) {
            return { failure: debugEnvelopeError('unsafe_read', `寄存器 ${name} 可能有读副作用`, { stage: 'preflight', details: { reason: 'side-effect-register', name } }) };
          }
        }
        normalized.push({ kind: item.kind, core: Number.isInteger(item.core) ? item.core : 0, names });
        continue;
      }
      if (item.kind === 'memory') {
        const problem = memoryRangeProblem(item.address, item.length, profile.memoryRegions);
        if (problem !== null) {
          return { failure: debugEnvelopeError('unsafe_read', `内存读取被拒绝：${problem}`, { stage: 'preflight', details: { reason: 'unsafe-memory', address: item.address, length: item.length, problem } }) };
        }
        normalized.push({ kind: 'memory', core: Number.isInteger(item.core) ? item.core : 0, address: item.address, length: item.length });
        continue;
      }
      if (item.kind === 'stack') {
        const depth = Number.isInteger(item.depth) ? item.depth : 8;
        if (depth < 1 || depth > 16) {
          return { failure: debugEnvelopeError('invalid_argument', 'stack.depth 必须是 1–16', { stage: 'validate', details: { reason: 'stack-depth' } }) };
        }
        normalized.push({ kind: 'stack', core: Number.isInteger(item.core) ? item.core : 0, depth });
        continue;
      }
      if (item.kind === 'variable' || item.kind === 'tasks') {
        const frame = Number.isInteger(item.frame) ? item.frame : 0;
        if (frame < 0 || frame > 16) return { failure: debugEnvelopeError('invalid_argument', 'frame 必须是 0–16 的整数', { stage: 'validate', details: { reason: 'frame-range' } }) };
        if (item.kind === 'variable' && textOf(item.name) === null) {
          return { failure: debugEnvelopeError('invalid_argument', 'variable 项需要 name', { stage: 'validate', details: { reason: 'variable-name-required' } }) };
        }
        normalized.push({ kind: item.kind, core: Number.isInteger(item.core) ? item.core : 0, name: textOf(item.name), frame });
        continue;
      }
      return { failure: debugEnvelopeError('unsupported', `不支持的读取类型 ${item.kind}`, { stage: 'preflight', details: { reason: 'item-kind-unsupported', kind: item.kind } }) };
    }
    return { items: normalized };
  }

  function readSnapshotItem(snapshot, item, snapshotCapability = null) {
    if (item.core !== 0) {
      return { kind: item.kind, core: item.core, status: 'unsupported', reason: 'core-not-examined' };
    }
    if (item.kind === 'fault') {
      const diagnostic = faultSnapshotDiagnostic({
        names: item.names,
        registers: snapshot.capture.registers,
        missingEntries: snapshot.capture.missing,
        capability: snapshotCapability,
      });
      return {
        core: 0,
        ...diagnostic,
        ...(diagnostic.missing.length === 0
          ? {}
          : { suggestion: `capture include registers names:${diagnostic.missing.join(',')}` }),
      };
    }
    if (item.kind === 'registers') {
      const values = {};
      const missing = [];
      for (const name of item.names) {
        if (Object.hasOwn(snapshot.capture.registers, name)) values[name] = snapshot.capture.registers[name];
        else missing.push(name);
      }
      if (missing.length === 0) return { kind: item.kind, core: 0, status: 'ok', values };
      return {
        kind: item.kind,
        core: 0,
        status: 'not_captured',
        values,
        missing,
        suggestion: `capture include registers names:${missing.join(',')}`,
      };
    }
    if (item.kind === 'memory') {
      const block = snapshot.capture.memory.find((candidate) => candidate.address === item.address && candidate.length === item.length);
      if (block !== undefined) return { kind: 'memory', core: 0, status: 'ok', ...block };
      return {
        kind: 'memory',
        core: 0,
        status: 'not_captured',
        address: item.address,
        length: item.length,
        suggestion: `capture include memory address:${item.address} length:${item.length}`,
      };
    }
    if (item.kind === 'stack') {
      if (snapshot.capture.stack === null) {
        return { kind: 'stack', core: 0, status: 'not_captured', suggestion: 'capture include stack depth' };
      }
      const words = snapshot.capture.stack.words.slice(0, item.depth);
      return {
        kind: 'stack',
        core: 0,
        status: 'ok',
        pointer: snapshot.capture.stack.pointer,
        depth: words.length,
        endian: 'little',
        words,
        unwind: { frame: 0, frames: 1, note: 'raw stack words only; DWARF/CFI unwinding is not performed' },
      };
    }
    if (item.kind === 'variable') {
      const metadata = (snapshot.variables ?? []).find((entry) => entry.name === item.name && entry.frame === item.frame);
      if (metadata === undefined) {
        const hasElf = snapshot.elf !== null && snapshot.elf !== undefined;
        return {
          kind: 'variable',
          core: 0,
          status: 'not_captured',
          name: item.name,
          frame: item.frame,
          reason: hasElf ? 'symbol-not-captured' : 'elf-not-captured',
          suggestion: `capture include variable name:${item.name} frame:${item.frame} with an elfRef`,
        };
      }
      return readVariableFromData(snapshot.capture, metadata, snapshot.elf);
    }
    if (item.kind === 'tasks') {
      const metadata = (snapshot.tasks ?? [])[0];
      if (metadata === undefined) {
        return {
          kind: 'tasks',
          core: 0,
          status: 'not_captured',
          reason: snapshot.elf === null || snapshot.elf === undefined ? 'elf-not-captured' : 'symbol-not-captured',
          suggestion: 'capture include tasks with an elfRef containing pxCurrentTCB',
        };
      }
      return readTasksFromData(snapshot.capture, metadata, snapshot.elf);
    }
    return {
      kind: item.kind,
      core: 0,
      status: 'not_captured',
      reason: 'symbols-not-captured',
      suggestion: 'unsupported inspect item kind',
    };
  }

  async function actionInspectRead(ctx, params, scope) {
    const problem = fiveToolProblemOf('debug_inspect', { action: 'read', ...params });
    if (problem !== null) return problem;
    const snapshotId = textOf(params.snapshotId);
    if (snapshotId !== null) {
      if (params.devSessionId !== undefined || params.live === true) {
        return debugEnvelopeError('invalid_argument', 'snapshotId 与 sessionId/live 只能二选一', { stage: 'validate', details: { reason: 'read-source-ambiguous' } });
      }
      const snapshot = snapshots.get(snapshotId) ?? null;
      const problem = snapshotProblem(snapshot, scope.projectKey);
      if (problem !== null) return problem;
      const snapshotProfile = targetProfileOfRecord(snapshot);
      if (snapshotProfile === null) {
        return debugEnvelopeError('unsupported', `快照引用了未知目标配置 ${String(snapshot?.targetProfileRef ?? '')}`, {
          stage: 'validate', executed: false, details: { reason: 'profile-unsupported', targetProfileRef: snapshot?.targetProfileRef ?? null },
        });
      }
      const normalized = normalizeItems(params.items, snapshotProfile);
      if (normalized.failure !== undefined) return normalized.failure;
      const snapshotCapability = snapshot.faultCapability ?? faultSnapshotCapabilityForProfile(snapshotProfile, snapshot.toolVersion ?? null);
      const items = normalized.items.map((item) => readSnapshotItem(snapshot, item, snapshotCapability));
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_inspect, 'succeeded', null, {
        sessionId: snapshot.sessionId,
        runId: snapshot.runId,
        snapshotId,
        stopId: snapshot.stopId,
        reason: 'snapshot-read',
      });
      const ownerRecord = sessions.get(snapshot.sessionId) ?? closedSessions.get(snapshot.sessionId) ?? null;
      const currentRunId = ownerRecord?.runId ?? null;
      const staleRun = currentRunId !== null && currentRunId !== snapshot.runId;
      return debugEnvelopeOk({
        action: 'read',
        source: 'snapshot',
        snapshotId,
        sessionId: snapshot.sessionId,
        generation: snapshot.generation,
        runId: snapshot.runId,
        currentRunId,
        staleRun,
        historicalOnly: staleRun,
        stopId: snapshot.stopId,
        observedAt: snapshot.capturedAt,
        consistency: snapshot.consistency,
        completeness: snapshot.completeness,
        captureStatus: snapshot.captureStatus ?? snapshot.completeness,
        items,
        summary: inspectItemsSummary(items),
      });
    }
    const found = recordOf(params, scope);
    if (found.failure !== undefined) return found.failure;
    const record = found.record;
    const liveProfile = targetProfileOfRecord(record);
    if (liveProfile === null) {
      return debugEnvelopeError('unsupported', `会话引用了未知目标配置 ${String(record?.targetProfileRef ?? '')}`, {
        stage: 'validate', executed: false, details: { reason: 'profile-unsupported', targetProfileRef: record?.targetProfileRef ?? null },
      });
    }
    const normalized = normalizeItems(params.items, liveProfile);
    if (normalized.failure !== undefined) return normalized.failure;
    if (sessions.has(record.session.sessionId) === false) return debugEnvelopeError('stale_session', '会话已关闭，实时读不可用', { stage: 'validate', details: { reason: 'session-closed' } });
    const inspectClosing = closingProblem(record);
    if (inspectClosing !== null) return inspectClosing;
    if (params.runId !== undefined && params.runId !== record.runId) {
      return debugEnvelopeError('stale_session', 'runId 不匹配，旧运行现场已失效', { stage: 'validate', details: { reason: 'run-mismatch', expected: record.runId, received: params.runId } });
    }
    if (params.stopId !== undefined && params.stopId !== record.stop?.stopId) {
      return debugEnvelopeError('stale_stop', 'stopId 不匹配，停止现场已变化', { stage: 'validate', details: { reason: 'stop-mismatch', expected: record.stop?.stopId ?? null, received: params.stopId } });
    }
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_inspect,
      action: 'inspect',
      deviceId: record.deviceId,
      impact: 'read',
      sessionId: record.session.sessionId,
      runId: record.runId,
      requestId: textOf(ctx?.operationId),
      record,
    });
    if (auth.failure !== undefined) return auth.failure;
    // 实时读只对已停核；不隐式 pause/reset/连接。调用方必须显式给 sessionId+generation。
    const registers = [...new Set(normalized.items.filter((item) => item.kind === 'registers' || item.kind === 'fault').flatMap((item) => item.names))];
    const memory = normalized.items.filter((item) => item.kind === 'memory').map((item) => ({ address: item.address, length: item.length }));
    const symbolItems = new Map();
    normalized.items.forEach((item, index) => {
      if (item.kind !== 'variable' && item.kind !== 'tasks') return;
      const resolved = resolveSymbolRead(record, item.kind, { name: item.name, frame: item.frame });
      symbolItems.set(index, resolved);
      if (resolved.ok === true) {
        const duplicate = memory.some((block) => block.address === resolved.memory.address && block.length === resolved.memory.length);
        if (!duplicate) memory.push(resolved.memory);
      }
    });
    const reply = await executeCancellable(record, {
      method: 'live-read',
      params: { core: 0, registers, memory },
      operationId: textOf(ctx?.operationId),
      signal: ctx?.signal ?? null,
      timeoutMs: requestTimeoutMs,
    }, ctx);
    const liveCapability = faultSnapshotCapabilityForProfile(liveProfile, record.evidence?.toolVersion ?? null);
    let data = reply?.value?.capture ?? {};
    if (reply?.ok !== true) {
      const partialCapture = isPlainObject(reply?.error?.details?.capture) ? reply.error.details.capture : null;
      const failureReason = reply?.error?.details?.reason ?? null;
      const faultRequestedNames = new Set(normalized.items
        .filter((item) => item.kind === 'fault' && item.core === 0)
        .flatMap((item) => item.names));
      const ordinaryRegisterRequestedNames = new Set(normalized.items
        .filter((item) => item.kind === 'registers' && item.core === 0)
        .flatMap((item) => item.names));
      const partialMissing = Array.isArray(partialCapture?.missing) ? partialCapture.missing : [];
      // 只有失败项全部属于 fault 独有请求寄存器集合时才作为 fault partial 诊断；
      // 普通寄存器/内存等非 fault 失败（含与 fault 寄存器同名的完全/部分重叠项）
      // 必须保留原始失败信封，不得吞成 ok:true partial。
      const faultOnlyPartial = partialCapture !== null
        && faultRequestedNames.size > 0
        && partialMissing.length > 0
        && partialMissing.every((entry) => entry?.kind === 'register'
          && typeof entry.name === 'string'
          && faultRequestedNames.has(entry.name)
          && !ordinaryRegisterRequestedNames.has(entry.name))
        && ['tcl-command-failed', 'register-missing', 'register-malformed', 'register-unsupported'].includes(failureReason);
      if (!faultOnlyPartial) return mapFailure(reply, { stage: 'read', executed: true, reference: record.session.sessionId });
      data = partialCapture;
    }
    const items = normalized.items.map((item, index) => {
      if (item.core !== 0) return { kind: item.kind, core: item.core, status: 'unsupported', reason: 'core-not-examined' };
      if (item.kind === 'fault') {
        return {
          core: 0,
          ...faultSnapshotDiagnostic({
            names: item.names,
            registers: data.registers ?? {},
            missingEntries: data.missing ?? [],
            capability: liveCapability,
          }),
        };
      }
      if (item.kind === 'registers') {
        const values = {};
        const missing = [];
        for (const name of item.names) {
          if (Object.hasOwn(data.registers ?? {}, name)) values[name] = data.registers[name];
          else missing.push(name);
        }
        return missing.length === 0
          ? { kind: item.kind, core: 0, status: 'ok', values }
          : { kind: item.kind, core: 0, status: 'not_captured', values, missing };
      }
      if (item.kind === 'memory') {
        const block = (data.memory ?? []).find((candidate) => candidate.address === item.address && candidate.length === item.length);
        return block === undefined
          ? { kind: 'memory', core: 0, status: 'not_captured', address: item.address, length: item.length }
          : { kind: 'memory', core: 0, status: 'ok', ...block };
      }
      if (item.kind === 'stack') {
        return data.stack === undefined || data.stack === null
          ? { kind: 'stack', core: 0, status: 'not_captured', suggestion: 'live stack read requires halted core and stack depth support' }
          : { kind: 'stack', core: 0, status: 'ok', pointer: data.stack.pointer, depth: Math.min(item.depth, data.stack.depth), words: data.stack.words.slice(0, item.depth) };
      }
      if (item.kind === 'variable' || item.kind === 'tasks') {
        const resolved = symbolItems.get(index);
        if (resolved === undefined || resolved.ok !== true) {
          return {
            kind: item.kind,
            core: 0,
            status: 'not_captured',
            ...item.kind === 'variable' ? { name: item.name, frame: item.frame } : {},
            reason: resolved?.reason ?? 'symbol-not-resolved',
            suggestion: resolved?.suggestion ?? 'provide a matching elfRef',
          };
        }
        return item.kind === 'variable'
          ? readVariableFromData(data, resolved.metadata, record.elf)
          : readTasksFromData(data, resolved.metadata, record.elf);
      }
      return { kind: item.kind, core: 0, status: 'not_captured', reason: 'symbols-not-captured' };
    });
    const faultItems = items.filter((item) => item.kind === 'fault');
    const hasPartialFault = faultItems.some((item) => item.status === 'partial');
    const hasNotCapturedFault = faultItems.some((item) => item.status === 'not_captured');
    const faultStatusFields = hasPartialFault
      ? { partial: true, captureStatus: 'partial', warning: 'fault-snapshot-partial' }
      : (hasNotCapturedFault
        ? { partial: false, captureStatus: 'not_captured', warning: 'fault-snapshot-not-captured' }
        : {});
    updateCore(record, 0, 'halted');
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_inspect, 'succeeded', null, {
      sessionId: record.session.sessionId,
      runId: record.runId,
      stopId: record.stop?.stopId ?? null,
      reason: 'live-read',
      ...grantUsed(auth.grant, params.grantRef),
    });
    return debugEnvelopeOk({
      action: 'read',
      source: 'live',
      sessionId: record.session.sessionId,
      generation: record.generation,
      runId: record.runId,
      stopId: record.stop?.stopId ?? null,
      observedAt: now(),
      consistency: reply.value?.consistency ?? { capturedWhileHalted: true, dmaOrOtherCoreMayWrite: true },
      ...faultStatusFields,
      items,
      summary: inspectItemsSummary(items),
    });
  }

  /* ───────────────────────── debug_control ───────────────────────── */

  function normalizeInclude(params, record) {
    const profile = targetProfileOfRecord(record);
    if (profile === null) {
      return {
        failure: debugEnvelopeError('unsupported', `记录引用了未知目标配置 ${String(record?.targetProfileRef ?? '')}`, {
          stage: 'validate', executed: false, details: { reason: 'profile-unsupported', targetProfileRef: record?.targetProfileRef ?? null },
        }),
      };
    }
    const registerSchema = profile.registerSchema;
    const defaultRegisterNames = profile.arch === 'arm-cortex-m' ? ['pc', 'lr', 'sp', 'psr'] : ['pc', 'ps', 'a1'];
    if (!Array.isArray(params.include) || params.include.length === 0) {
      return { failure: debugEnvelopeError('invalid_argument', 'capture 需要非空 include', { stage: 'validate', details: { reason: 'include-required' } }) };
    }
    if (params.include.length > DEBUG_LIMITS.maxCaptureItems) {
      return { failure: debugEnvelopeError('invalid_argument', 'include 项过多', { stage: 'validate', details: { reason: 'include-limit' } }) };
    }
    const registers = new Set();
    const faultRegisters = [];
    const memory = [];
    const optional = [];
    const variables = [];
    const tasks = [];
    let stackDepth = null;
    let totalBytes = 0;
    const addMemory = (block) => {
      if (!memory.some((item) => item.address === block.address && item.length === block.length)) memory.push(block);
    };
    for (const entry of params.include) {
      if (!isPlainObject(entry) || typeof entry.kind !== 'string') {
        return { failure: debugEnvelopeError('invalid_argument', 'include 项必须是带 kind 的对象', { stage: 'validate', details: { reason: 'include-shape' } }) };
      }
      const required = entry.required === true;
      if (entry.kind === 'registers' || entry.kind === 'fault') {
        const names = entry.kind === 'fault' ? [...registerSchema.faultRegisters] : (Array.isArray(entry.names) ? entry.names : defaultRegisterNames);
        for (const name of names) {
          if (entry.kind === 'fault' && typeof name === 'string') faultRegisters.push(name);
          if (typeof name !== 'string' || !registerSchema.names.includes(name)) {
            if (required) return { failure: debugEnvelopeError('unsupported', `不支持的寄存器 ${String(name)}`, { stage: 'preflight', details: { reason: 'register-unsupported', name } }) };
            optional.push({ kind: 'register', name, reason: 'register-unsupported' });
            continue;
          }
          if (registerSchema.hasSideEffect(name)) {
            return { failure: debugEnvelopeError('unsafe_read', `寄存器 ${name} 可能有读副作用`, { stage: 'preflight', details: { reason: 'side-effect-register', name } }) };
          }
          registers.add(name);
        }
        continue;
      }
      if (entry.kind === 'memory') {
        const problem = memoryRangeProblem(entry.address, entry.length, profile.memoryRegions);
        if (problem !== null) {
          return { failure: debugEnvelopeError('unsafe_read', `内存读取被拒绝：${problem}`, { stage: 'preflight', details: { reason: 'unsafe-memory', address: entry.address, length: entry.length, problem } }) };
        }
        totalBytes += entry.length;
        addMemory({ address: entry.address, length: entry.length });
        continue;
      }
      if (entry.kind === 'stack') {
        const depth = Number.isInteger(entry.depth) ? entry.depth : 8;
        if (depth < 1 || depth > 16) return { failure: debugEnvelopeError('invalid_argument', 'stack.depth 必须是 1–16', { stage: 'validate', details: { reason: 'stack-depth' } }) };
        stackDepth = depth;
        totalBytes += depth * 4;
        continue;
      }
      if (entry.kind === 'variable' || entry.kind === 'tasks') {
        const frame = Number.isInteger(entry.frame) ? entry.frame : 0;
        if (frame < 0 || frame > 16) {
          return { failure: debugEnvelopeError('invalid_argument', 'frame 必须是 0–16 的整数', { stage: 'validate', details: { reason: 'frame-range' } }) };
        }
        if (entry.kind === 'variable' && textOf(entry.name) === null) {
          return { failure: debugEnvelopeError('invalid_argument', 'variable 项需要 name', { stage: 'validate', details: { reason: 'variable-name-required' } }) };
        }
        const resolved = resolveSymbolRead(record, entry.kind, { name: entry.name, frame });
        if (resolved.ok !== true) {
          if (required) {
            const code = resolved.reason === 'unsafe-memory' ? 'unsafe_read' : 'unsupported';
            return {
              failure: debugEnvelopeError(code, `${entry.kind} 无法在暂停前解析：${resolved.reason}`, {
                stage: 'preflight',
                details: { reason: resolved.reason, kind: entry.kind, ...textOf(entry.name) === null ? {} : { name: entry.name }, ...resolved.detail ? { detail: resolved.detail } : {} },
                next: resolved.suggestion ?? null,
              }),
            };
          }
          optional.push({
            kind: entry.kind,
            reason: resolved.reason,
            ...textOf(entry.name) === null ? {} : { name: entry.name },
            ...entry.kind === 'variable' ? { frame } : {},
            ...resolved.suggestion === undefined ? {} : { suggestion: resolved.suggestion },
          });
          continue;
        }
        totalBytes += resolved.memory.length;
        addMemory(resolved.memory);
        if (entry.kind === 'variable') variables.push(resolved.metadata);
        else tasks.push(resolved.metadata);
        continue;
      }
      return { failure: debugEnvelopeError('unsupported', `不支持的采集类型 ${entry.kind}`, { stage: 'preflight', details: { reason: 'include-kind-unsupported', kind: entry.kind } }) };
    }
    if (totalBytes > DEBUG_LIMITS.maxCaptureBytes) {
      return { failure: debugEnvelopeError('invalid_argument', `采集预算超限（${totalBytes} > ${DEBUG_LIMITS.maxCaptureBytes} 字节）`, { stage: 'validate', details: { reason: 'capture-budget' } }) };
    }
    if (registers.size === 0) {
      return { failure: debugEnvelopeError('invalid_argument', 'capture 至少需要一组寄存器', { stage: 'validate', details: { reason: 'registers-required' } }) };
    }
    const memoryBytes = memory.reduce((sum, block) => sum + block.length, 0);
    const requiredItems = registers.size + memory.length + (stackDepth === null ? 0 : 1);
    const requiredBytes = registers.size * 4 + memoryBytes + (stackDepth === null ? 0 : stackDepth * 4);
    return {
      plan: {
        registers: [...registers],
        faultRegisters: [...new Set(faultRegisters)],
        memory,
        stackDepth,
        optional,
        variables,
        tasks,
        requiredItems,
        requiredBytes,
        totalBytes: requiredBytes,
      },
    };
  }

  async function actionCapture(ctx, params, scope) {
    const problem = controlProblemOf(params);
    if (problem !== null) return problem;
    const found = recordOf(params, scope);
    if (found.failure !== undefined) return found.failure;
    const record = found.record;
    // 先按 requestId 判重放；只有新请求才做 stopId/generation 等现场校验，避免同一
    // 请求重试因现场已推进而被误判为陈旧。
    return idempotent({
      ctx,
      projectKey: scope.projectKey,
      targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`,
      requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control,
      params: { action: 'capture', ...params },
      run: () => captureValidated(ctx, params, scope, record),
    });
  }

  async function captureValidated(ctx, params, scope, record) {
    if (sessions.has(record.session.sessionId) === false) return debugEnvelopeError('stale_session', '会话已关闭', { stage: 'validate', details: { reason: 'session-closed' } });
    const captureClosing = closingProblem(record);
    if (captureClosing !== null) return captureClosing;
    if (!active) return disabledFailure();
    const core = debugControlValue('capture', params, 'core');
    if (params.runId !== undefined && params.runId !== record.runId) {
      return debugEnvelopeError('stale_session', 'runId 不匹配', { stage: 'validate', details: { reason: 'run-mismatch', expected: record.runId } });
    }
    if (params.stopId !== undefined && params.stopId !== record.stop?.stopId) {
      return debugEnvelopeError('stale_stop', 'stopId 不匹配，停止现场已经变化', { stage: 'validate', details: { reason: 'stop-mismatch', expected: record.stop?.stopId ?? null, received: params.stopId } });
    }
    const resume = debugControlValue('capture', params, 'resume');
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control,
      action: 'capture',
      deviceId: record.deviceId,
      impact: 'capture',
      sessionId: record.session.sessionId,
      runId: record.runId,
      requestId: params.requestId,
      record,
    });
    if (auth.failure !== undefined) return auth.failure;
    const normalized = normalizeInclude(params, record);
    if (normalized.failure !== undefined) return normalized.failure;
    const plan = normalized.plan;
    const maxPauseMs = debugControlValue('capture', params, 'maxPauseMs');
    const maxItems = debugControlValue('capture', params, 'maxItems');
    const maxBytes = debugControlValue('capture', params, 'maxBytes');
    // S4：实际传入的 maxItems/maxBytes 在暂停前核对；必需项本身就超限时直接拒绝，不 halt。
    if (plan.requiredItems > maxItems || plan.requiredBytes > maxBytes) {
      return debugEnvelopeError('invalid_argument', `capture 预算不足：必需 ${plan.requiredItems} 项/${plan.requiredBytes} 字节，超过 maxItems=${maxItems}/maxBytes=${maxBytes}`, {
        stage: 'preflight', executed: false,
        details: {
          reason: 'capture-budget-exceeded',
          requiredItems: plan.requiredItems, maxItems,
          requiredBytes: plan.requiredBytes, maxBytes,
          capture: 'not_started', captureStatus: 'not_started',
        },
        operationId: textOf(ctx?.operationId),
        capture: 'not_started',
        captureStatus: 'not_started',
        restore: 'not_needed',
        restoreFailed: false,
      });
    }
    return captureNow(ctx, params, scope, record, plan, maxPauseMs, auth.grant, { maxItems, maxBytes });
  }

  function captureStatusFrom(value, details) {
    const raw = typeof details?.captureStatus === 'string' ? details.captureStatus
      : typeof value?.captureStatus === 'string' ? value.captureStatus : null;
    if (raw === 'not_started' || raw === 'partial' || raw === 'failed' || raw === 'complete') return raw;
    return null;
  }

  async function captureNow(ctx, params, scope, record, plan, maxPauseMs, grant, budget = {}) {
    const operationId = textOf(ctx?.operationId);
    if (record.session.state !== 'open') return debugEnvelopeError('stale_session', '会话不在 open 状态', { stage: 'validate', executed: false, details: { reason: 'session-not-open' } });
    const summary = record.session.summary();
    if (summary.command?.state === 'running') {
      return debugEnvelopeError('busy', '会话已有在途控制命令', {
        stage: 'preflight',
        executed: false,
        retryable: true,
        reference: summary.command.operationId ?? null,
        details: { reason: 'command-in-flight' },
      });
    }
    const initialRunId = record.runId;
    const initialStopId = record.stop?.stopId ?? null;
    // 每次暂停/恢复都重新按 Host 项目作用域、真实目标、动作影响与撤销记录复核。
    let revoked = false;
    let stoppedAuthorizing = false;
    let cleanupPhase = false;
    let haltedByUs = false;
    let ownedHalt = null;
    // DOT-004：发 halt 前即记录原运行态与本次在途指令；撤权/到期后仍可仅据此核对归属。
    let haltAttempt = null;
    const leaseToken = Object.freeze({ id: ++haltLeaseSequence, sessionId: record.session.sessionId });
    const authorizer = ctx?.controlAuthorizer ?? ctx?.controlPolicy?.authorizer ?? null;
    const subject = { scope, record: ctx.clientRecord, clientId: ctx.clientId, deviceId: record.deviceId };
    const registerOwnedHalt = () => {
      if (!haltedByUs || ownedHalt !== null) return;
      if (typeof authorizer?.registerOwnedHalt !== 'function') return;
      ownedHalt = authorizer.registerOwnedHalt(subject);
    };
    const markHaltedByUs = () => { haltedByUs = true; registerOwnedHalt(); };
    const enterCleanupPhase = () => { cleanupPhase = true; };
    const beginHalt = (info = {}) => {
      if (haltAttempt !== null) return false;
      haltAttempt = Object.freeze({
        leaseToken,
        operationId,
        sessionId: record.session.sessionId,
        deviceId: record.deviceId,
        channelId: record.channelId ?? null,
        generation: record.generation,
        runId: record.runId,
        initialStopId,
        core: Number.isInteger(info?.core) ? info.core : 0,
        before: typeof info?.before === 'string' ? info.before : 'running',
        lease: record.inFlightLease ?? null,
        at: now(),
      });
      if (record.haltLease === null || record.haltLease === undefined) record.haltLease = leaseToken;
      return true;
    };
    // 归属判定完全基于本会话/本次操作/通道代次/目标核/租约/run/stop，
    // 绝不依赖跨会话全局在途命令计数：其他独立会话并发执行不影响本会话的恢复义务。
    const ownedHaltStillOwned = () => {
      if (haltAttempt === null || ownedHalt === null || haltedByUs !== true) return false;
      if (record.session.sessionId !== haltAttempt.sessionId || record.deviceId !== haltAttempt.deviceId) return false;
      if ((record.channelId ?? null) !== haltAttempt.channelId) return false;
      if (record.generation !== haltAttempt.generation || record.runId !== haltAttempt.runId) return false;
      if (haltAttempt.core !== 0) return false;
      if (record.closing === true || record.session.state !== 'open') return false;
      if ((record.stop?.stopId ?? null) !== haltAttempt.initialStopId) return false;
      if (registryIdentityProblem(record) !== null) return false;
      if (sessions.get(record.session.sessionId) !== record) return false;
      // 本会话内仍必须是本次 capture 在独占执行，没有插入关闭/接管/其他命令。
      const lease = record.inFlightLease;
      if (record.inFlight === null || lease === null || lease === undefined) return false;
      if (lease.sessionId !== haltAttempt.sessionId || lease.deviceId !== haltAttempt.deviceId
        || lease.channelId !== haltAttempt.channelId || lease.generation !== haltAttempt.generation
        || lease.runId !== haltAttempt.runId || lease.operationId !== haltAttempt.operationId
        || lease.closing === true) return false;
      if (haltAttempt.lease !== null && lease !== haltAttempt.lease) return false;
      if (haltAttempt.lease !== null && (lease.sequence === null || haltAttempt.lease.sequence === null)) return false;
      const currentCommand = record.session.summary?.().command ?? null;
      if (currentCommand === null || currentCommand.state !== 'running') return false;
      if (currentCommand.operationId !== haltAttempt.operationId) return false;
      if (haltAttempt.lease?.sequence !== undefined && currentCommand.sequence !== haltAttempt.lease.sequence) return false;
      if (record.haltLease !== null && record.haltLease !== leaseToken) return false;
      return typeof authorizer?.hasOwnedHalt === 'function' && authorizer.hasOwnedHalt(subject);
    };
    const canCapture = () => {
      const check = authorizeHostAction(ctx, {
        action: 'capture', impacts: ['capture'], deviceId: record.deviceId,
      });
      if (check.ok !== true) {
        // 令牌/连接活体授权失效：立即停止后续读取/控制；仅保留下方 cleanupPhase 的有限
        // owned-halt 恢复。
        revoked = true;
        stoppedAuthorizing = true;
      } else if (haltedByUs && ownedHalt !== null && !ownedHaltStillOwned()) {
        // 归属/代次/独占权已变化：停止读取，也绝不允许后续清理据此恢复。
        revoked = true;
        stoppedAuthorizing = true;
      } else registerOwnedHalt();
      return !revoked;
    };
    // 清理责任只覆盖本次明确暂停、原本 running 的目标；不因发起者撤权/到期而剥夺恢复能力，
    // 也不允许读取或恢复原本已 halted 的设备，不得借清理授予通用恢复。
    const canClean = (use = false) => {
      // 只在读取已停止和清理阶段允许 owned-halt 恢复；halt 确认后尚未停读时不可借它继续读取。
      if (cleanupPhase) {
        if (!ownedHaltStillOwned()) return false;
        if (use) recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          requestId: params.requestId, stage: 'authorize-owned-halt-cleanup', grantResult: 'used',
        });
        return true;
      }
      const check = authorizeHostAction(ctx, {
        action: 'cleanup', impacts: ['control'], deviceId: record.deviceId,
      });
      if (check.ok !== true) return false;
      if (use) recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
        sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
        requestId: params.requestId, stage: 'authorize-cleanup', grantResult: 'used',
      });
      return true;
    };
    // 预检：先确认链路与 CPU0 状态，不 halt；必需项不可得就到此为止。
    const preflight = await executeCancellable(record, {
      method: 'state', params: { canCapture },
      operationId,
      signal: ctx?.signal ?? null,
      timeoutMs: requestTimeoutMs,
    }, ctx);
    if (preflight?.ok !== true) return mapFailure(preflight, { stage: 'precheck', executed: true, reference: operationId });
    if (record.runId !== initialRunId) {
      return debugEnvelopeError('stale_session', '预检期间运行已切换，旧 capture 请求失效', { stage: 'precheck', executed: false, details: { reason: 'run-mismatch', expected: record.runId, received: initialRunId } });
    }
    if ((record.stop?.stopId ?? null) !== initialStopId) {
      return debugEnvelopeError('stale_stop', '预检期间停止现场已变化', { stage: 'precheck', executed: false, details: { reason: 'stop-mismatch', expected: record.stop?.stopId ?? null, received: initialStopId } });
    }
    const core0 = (preflight.value?.cores ?? []).find((core) => core.core === 0);
    if (core0 === undefined || core0.state === 'unknown') {
      return debugEnvelopeError('state_unknown', 'CPU0 原状态未知，拒绝自动暂停', {
        stage: 'precheck',
        executed: false,
        details: { reason: 'state-unknown' },
      });
    }
    const beforeCapture = record.lastCores?.[0]?.state ?? 'unknown';
    const preflightPc = core0.state === 'halted' && typeof core0.pc === 'string' && core0.pc !== ''
      ? core0.pc
      : null;
    if (preflightPc !== null) record.lastPc = preflightPc;
    recordHaltTransition(record, { before: beforeCapture, after: core0.state, pc: preflightPc, source: 'capture-precheck' });
    updateCore(record, 0, core0.state, core0.state === 'unknown' ? { reason: 'state-unknown' } : {});
    // 锁内复核：真正下发 capture 前再次核对 run/stop 与关闭状态，迟到命令不得改绑到新现场。
    const captureClosing = closingProblem(record);
    if (captureClosing !== null) return captureClosing;
    if (record.runId !== initialRunId) {
      return debugEnvelopeError('stale_session', '执行前复核发现运行已切换，旧 capture 请求失效', { stage: 'preflight', executed: false, details: { reason: 'run-mismatch', expected: record.runId, received: initialRunId } });
    }
    if ((record.stop?.stopId ?? null) !== initialStopId) {
      return debugEnvelopeError('stale_stop', '执行前复核发现停止现场已变化', { stage: 'preflight', executed: false, details: { reason: 'stop-mismatch', expected: record.stop?.stopId ?? null, received: initialStopId } });
    }
    const reply = await executeTracked(record, {
      method: 'capture',
      params: {
        canCapture, canClean, markHaltedByUs, enterCleanupPhase, beginHalt,
        core: 0,
        registers: plan.registers,
        memory: plan.memory,
        stackDepth: plan.stackDepth,
        resume: 'if_running',
        pauseBudgetMs: maxPauseMs,
        maxItems: budget.maxItems ?? params.maxItems ?? DEBUG_LIMITS.maxItems,
        maxBytes: budget.maxBytes ?? params.maxBytes ?? DEBUG_LIMITS.maxCaptureBytes,
        requiredItemCount: plan.requiredItems,
        requiredBytes: plan.requiredBytes,
      },
      operationId,
      signal: ctx?.signal ?? null,
      timeoutMs: maxPauseMs + requestTimeoutMs,
    });
    if (record.haltLease === leaseToken) record.haltLease = null;
    const details = isPlainObject(reply?.error?.details) ? reply.error.details : {};
    const value = isPlainObject(reply?.value) ? reply.value : {};
    const captured = isPlainObject(details.capture) ? details.capture : (isPlainObject(value.capture) ? value.capture : null);
    const before = details.before ?? value.before ?? null;
    const after = details.after ?? value.after ?? null;
    const restore = details.restore ?? value.restore ?? 'unknown';
    haltedByUs = details.haltedByUs === true || value.haltedByUs === true || haltedByUs;
    // owned-halt 只覆盖本次确实暂停了原本 running 的目标；原本 halted 的设备不登记、不恢复。
    if (ownedHalt !== null && !(haltedByUs && beforeCapture === 'running')) {
      authorizer.releaseOwnedHalt(subject);
      ownedHalt = null;
    }
    const ownership = details.ownership ?? value.ownership ?? null;
    const haltDurationMs = details.haltDurationMs ?? value.haltDurationMs ?? 0;
    const warning = typeof details.warning === 'string' ? details.warning : typeof value.warning === 'string' ? value.warning : null;
    const warnings = warning === null ? [] : [warning];
    const restoreFailed = details.restoreFailed === true || restore === 'unverified';
    const budgetExhausted = details.budgetExhausted === true || value.budgetExhausted === true || captured?.budgetExhausted === true;
    const captureStatus = captureStatusFrom(value, details)
      ?? (reply?.ok === true ? 'complete' : (Array.isArray(captured?.missing) && captured.missing.length > 0 ? 'partial' : 'failed'));
    const missing = [...(Array.isArray(captured?.missing) ? captured.missing : []), ...plan.optional];
    const faultSnapshot = Array.isArray(plan.faultRegisters) && plan.faultRegisters.length > 0
      ? {
        core: 0,
        ...faultSnapshotDiagnostic({
          names: plan.faultRegisters,
          registers: captured?.registers ?? {},
          missingEntries: missing,
          capability: faultSnapshotCapabilityForProfile(targetProfileOfRecord(record), record.evidence?.toolVersion ?? null),
        }),
      }
      : null;
    const observedFirmware = firmwareFingerprintOf(details) ?? firmwareFingerprintOf(value);
    if (observedFirmware !== null) {
      if (record.firmwareFingerprint !== null && observedFirmware !== record.firmwareFingerprint) {
        try { rotateRun(record, 'firmware-change'); } catch { /* 运行切换失败不伪造新身份 */ }
      }
      record.firmwareFingerprint = observedFirmware;
    }

    if (ownedHalt !== null) {
      authorizer.releaseOwnedHalt(subject);
      ownedHalt = null;
    }

    if (reply?.ok !== true) {
      let snapshot = null;
      let stop = null;
      if (captured !== null && (captureStatus === 'complete' || captureStatus === 'partial')) {
        const owner = ownership === 'owned' ? 'host-capture' : (ownership === 'pre-existing' ? 'pre-existing' : 'target');
        stop = nextStop('capture', owner, 0, { before, after, haltedByUs });
        snapshot = takeSnapshot(record, {
          core: 0, before, after, capture: captured, consistency: details.consistency, captureStatus,
        }, stop, { variables: plan.variables, tasks: plan.tasks });
        if (snapshot === null) return targetProfileFailureOfRecord(record);
        record.stop = stop;
      }
      record.lastRestore = restore;
      const coreState = after === 'running' ? 'running' : after === 'halted' ? 'halted' : 'unknown';
      updateCore(record, 0, coreState, coreState === 'unknown' ? { reason: restoreFailed ? 'restore-unverified' : (warning ?? 'capture-failed') } : {});
      const mapped = mapFailure(reply, { stage: restoreFailed ? 'verify_resume' : 'capture', executed: true, reference: snapshot?.snapshotId ?? operationId });
      if (warning !== null) mapped.error.details = { ...(mapped.error.details ?? {}), warning };
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'failed', mapped.error.code, {
        sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
        ...snapshot === null ? {} : { snapshotId: snapshot.snapshotId },
        ...stop === null ? {} : { stopId: stop.stopId },
        core: 0, reason: mapped.error.details?.reason ?? 'capture-failed', stage: mapped.error.stage,
        requestId: params.requestId,
        ...grantUsed(grant, params.grantRef),
        ...(revoked ? { grantResult: 'revoked-or-expired' } : {}),
      });
      mark(record, 'debug.control.capture', 'failed', operationId, {
        snapshotId: snapshot?.snapshotId ?? null,
        snapshotExpiresAt: snapshot?.expiresAt ?? null,
        captureStatus,
        capture: captureStatus,
        before,
        after,
        restore,
        restoreStatus: restore,
        restoreFailed,
        ownership,
        stopId: stop?.stopId ?? record.stop?.stopId ?? null,
        warning,
        error: mapped.error.code ?? 'capture-failed',
      }, identityOf(ctx));
      return {
        ...mapped,
        operationId,
        status: 'failed',
        runId: record.runId,
        observedAt: record.lastAt,
        snapshotId: snapshot?.snapshotId ?? null,
        capture: captureStatus,
        captureStatus,
        completeness: captureStatus === 'complete' ? 'complete' : captureStatus === 'partial' ? 'partial' : 'failed',
        core: 0,
        before,
        after,
        restore,
        restoreStatus: restore,
        restoreFailed,
        haltedByUs,
        ownership,
        stopId: stop?.stopId ?? record.stop?.stopId ?? null,
        haltDurationMs,
        missing,
        budgetExhausted,
        ...(faultSnapshot === null ? {} : { faultSnapshot }),
        ...warning === null ? {} : { warning, warnings },
      };
    }

    const stop = nextStop('capture', 'host-capture', 0, { before, after, haltedByUs });
    const snapshot = takeSnapshot(record, {
      core: 0,
      before,
      after,
      capture: captured ?? { registers: {}, memory: [], stack: null, missing: [] },
      consistency: value.consistency,
      captureStatus,
    }, stop, { variables: plan.variables, tasks: plan.tasks });
    if (snapshot === null) return targetProfileFailureOfRecord(record);
    record.stop = stop;
    record.lastRestore = restore;
    updateCore(record, 0, after === 'running' ? 'running' : after === 'halted' ? 'halted' : 'unknown', {
      ...after === 'running' || after === 'halted' ? {} : { reason: 'state-unknown' },
    });
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
      sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
      snapshotId: snapshot.snapshotId, stopId: stop.stopId, core: 0, reason: 'capture', stage: 'complete', requestId: params.requestId,
      ...grantUsed(grant, params.grantRef),
    });
    mark(record, 'debug.control.capture', 'succeeded', operationId, {
      snapshotId: snapshot.snapshotId,
      snapshotExpiresAt: snapshot.expiresAt,
      captureStatus,
      capture: captureStatus,
      before,
      after,
      restore,
      restoreStatus: restore,
      restoreFailed: false,
      ownership,
      stopId: stop.stopId,
      warning: null,
      error: null,
    }, identityOf(ctx));
    return debugEnvelopeOk({
      operationId,
      status: 'succeeded',
      runId: record.runId,
      observedAt: record.lastAt,
      snapshotId: snapshot.snapshotId,
      capture: captureStatus,
      captureStatus,
      core: 0,
      before,
      after,
      stopId: stop.stopId,
      restore: {
        status: restore,
        haltedByUs,
        readBack: after,
        ownership,
        stopIdentity: value.stopIdentity ?? null,
      },
      ownership,
      haltedByUs,
      haltDurationMs,
      missing,
      budgetExhausted,
      ...(faultSnapshot === null ? {} : { faultSnapshot }),
      consistency: value.consistency,
      completeness: snapshot.completeness,
      ...warning === null ? {} : { warning, warnings },
      source: 'real',
      simulated: false,
    });
  }

  async function actionHalt(ctx, params, scope) {
    const problem = controlProblemOf(params);
    if (problem !== null) return problem;
    const found = recordOf(params, scope);
    if (found.failure !== undefined) return found.failure;
    const record = found.record;
    if (sessions.has(record.session.sessionId) === false) return debugEnvelopeError('stale_session', '会话已关闭', { stage: 'validate', details: { reason: 'session-closed' } });
    const haltClosing = closingProblem(record);
    if (haltClosing !== null) return haltClosing;
    if (!active) return disabledFailure();
    const core = debugControlValue('halt', params, 'core');
    if (params.runId !== undefined && params.runId !== record.runId) {
      return debugEnvelopeError('stale_session', 'runId 不匹配，旧运行现场已失效', { stage: 'validate', details: { reason: 'run-mismatch', expected: record.runId, received: params.runId } });
    }
    if (params.stopId !== undefined && params.stopId !== record.stop?.stopId) {
      return debugEnvelopeError('stale_stop', 'stopId 不匹配', { stage: 'validate', details: { reason: 'stop-mismatch', expected: record.stop?.stopId ?? null } });
    }
    if (params.expectedState !== undefined && record.lastCores?.[0]?.state !== params.expectedState) {
      return debugEnvelopeError('invalid_argument', 'expectedState 与当前核状态不一致', { stage: 'preflight', details: { reason: 'expected-state-mismatch', expected: params.expectedState, actual: record.lastCores?.[0]?.state ?? 'unknown' } });
    }
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control, action: 'halt', deviceId: record.deviceId, impact: 'control',
      sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
    });
    if (auth.failure !== undefined) return auth.failure;
    return idempotent({
      ctx, projectKey: scope.projectKey, targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`, requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control, params: { action: 'halt', ...params },
      run: async () => {
        const reply = await executeCancellable(record, { method: 'halt', operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs }, ctx);
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'halt', executed: true });
        // F3：before 取适配器 halt 预检读到的真实原状态，不用可能滞后的会话缓存（否则与上一步 inspect 的 before 不一致）。
        const before = typeof reply.value?.before === 'string' && reply.value.before !== ''
          ? reply.value.before
          : (record.lastCores?.[0]?.state ?? 'unknown');
        if (reply.value?.changed === true) {
          recordStop(record, nextStop('manual_halt', 'manual', 0, { before, after: 'halted', haltedByUs: true }), { reason: 'manual_halt' });
        }
        updateCore(record, 0, 'halted');
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          stopId: record.stop?.stopId ?? null, core: 0, reason: 'halt', stage: 'complete', requestId: params.requestId,
          ...grantUsed(auth.grant, params.grantRef),
        });
        mark(record, 'debug.control.halt', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
        return debugEnvelopeOk({
          action: 'halt', operationId: textOf(ctx?.operationId), core: 0,
          changed: reply.value?.changed === true,
          alreadyHalted: reply.value?.alreadyHalted === true,
          before, after: 'halted', stopId: record.stop?.stopId ?? null,
          source: 'real', simulated: false,
        });
      },
    });
  }

  async function actionResume(ctx, params, scope) {
    const problem = controlProblemOf(params);
    if (problem !== null) return problem;
    const found = recordOf(params, scope);
    if (found.failure !== undefined) return found.failure;
    const record = found.record;
    if (sessions.has(record.session.sessionId) === false) return debugEnvelopeError('stale_session', '会话已关闭', { stage: 'validate', details: { reason: 'session-closed' } });
    const resumeClosing = closingProblem(record);
    if (resumeClosing !== null) return resumeClosing;
    if (!active) return disabledFailure();
    const core = debugControlValue('resume', params, 'core');
    if (params.runId !== undefined && params.runId !== record.runId) {
      return debugEnvelopeError('stale_session', 'runId 不匹配，旧运行现场已失效', { stage: 'validate', details: { reason: 'run-mismatch', expected: record.runId, received: params.runId } });
    }
    if (params.stopId !== undefined && params.stopId !== record.stop?.stopId) {
      return debugEnvelopeError('stale_stop', 'stopId 不匹配', { stage: 'validate', details: { reason: 'stop-mismatch', expected: record.stop?.stopId ?? null } });
    }
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control, action: 'resume', deviceId: record.deviceId, impact: 'control',
      sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
    });
    if (auth.failure !== undefined) return auth.failure;
    return idempotent({
      ctx, projectKey: scope.projectKey, targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`, requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control, params: { action: 'resume', ...params },
      run: async () => {
        const before = record.lastCores?.[0]?.state ?? 'unknown';
        const reply = await executeCancellable(record, { method: 'resume', operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs }, ctx);
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'resume', executed: true });
        if (reply.value?.state === 'halted') {
          // 本次停止原因只按本次回读的 PC 判断，不回退历史 lastPc。
          const pc = typeof reply.value?.pc === 'string' && reply.value.pc !== '' ? reply.value.pc : null;
          const hit = haltReasonFor(record, pc);
          const stop = nextStop(hit.reason, 'hardware', 0, { before, after: 'halted', haltedByUs: false });
          recordStop(record, stop, { reason: hit.reason, source: 'resume', pc, ...hit });
          updateCore(record, 0, 'halted');
          if (pc !== null) record.lastPc = pc;
          recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, hit.reason === 'halted' ? 'failed' : 'succeeded',
            hit.reason === 'halted' ? 'state_unknown' : null, {
              sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
              stopId: stop.stopId, core: 0, reason: 'resume-halted', stage: 'verify_resume', requestId: params.requestId,
              ...grantUsed(auth.grant, params.grantRef),
            });
          mark(record, 'debug.control.resume', hit.reason === 'halted' ? 'failed' : 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
          if (hit.reason === 'halted') {
            return debugEnvelopeError('state_unknown', 'resume 后目标 halted，原因未知', {
              stage: 'verify_resume', executed: true, reference: stop.stopId,
              details: { reason: 'halted-unknown', before, pc },
              action: 'resume', changed: true, after: 'halted', stopId: stop.stopId, source: 'real', simulated: false,
            });
          }
          return debugEnvelopeOk({
            action: 'resume', operationId: textOf(ctx?.operationId), core: 0,
            changed: reply.value?.changed === true,
            alreadyRunning: false,
            after: 'halted', stopId: stop.stopId,
            hit, warning: 'resume-halted-by-debug-event',
            source: 'real', simulated: false,
          });
        }
        updateCore(record, 0, 'running');
        if (record.stop?.cores?.[0] !== undefined) record.stop.cores[0].after = 'running';
        mark(record, 'debug.control.resume', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          stopId: record.stop?.stopId ?? null, core: 0, reason: 'resume', stage: 'complete', requestId: params.requestId,
          ...grantUsed(auth.grant, params.grantRef),
        });
        return debugEnvelopeOk({
          action: 'resume', operationId: textOf(ctx?.operationId), core: 0,
          changed: reply.value?.changed === true,
          alreadyRunning: reply.value?.alreadyRunning === true,
          after: 'running', stopId: record.stop?.stopId ?? null,
          source: 'real', simulated: false,
        });
      },
    });
  }

  /* ───────────────────────── PR-B：前端人工主动接管（仅壳专用入口） ───────────────────────── */

  /**
   * `shell.debug.takeover` 的处理器（root token + 已验证 shell 身份，actor=human）。
   *
   * 这是明窗对**已由 Agent 打开的调试会话**做人工暂停/恢复/断开/交还的唯一入口：
   * - op：acquire / release / halt / resume / close / step / breakpoint_temp_set /
   *   run_to_breakpoint；不提供新建/重连/普通断点/寄存器/内存/复位/烧录/实验等入口；
   * - 每次请求绑定 sessionId + generation，会话关闭或代次变化立即 stale_session，旧接管失效；
   * - 复用 DebugSession 单在途、权限与清理路径；不实现第二条硬件执行路径；
   * - PR-1（item 243）：临时断点独立台账，不覆盖原有断点；显式 release 只清本次临时断点，
   *   回读 CPU/PC/停止原因/断点差异并返回结构化交接摘要（明确标注 Host 无通知/图片能力）；
   * - 不停止/取消 Agent 任务；不自动恢复 CPU；关窗或切换会话不改变会话/CPU 状态。
   */
  async function shellTakeover({ ctx, params } = {}) {
    const source = isPlainObject(params) ? params : {};
    const identity = isPlainObject(ctx?.identity) ? ctx.identity : {};
    if (identity.actor !== 'human' || identity.kind !== 'shell' || ctx?.capabilities?.humanTerminalInput !== true) {
      return debugEnvelopeError('permission_denied', '仅本机壳身份可主动接管', {
        stage: 'authorize', executed: false,
        details: { reason: 'human-shell-required' },
      });
    }
    const op = textOf(source.op);
    if (op === null || ![
      'acquire', 'release', 'halt', 'resume', 'close',
      'step', 'breakpoint_temp_set', 'run_to_breakpoint',
    ].includes(op)) {
      return debugEnvelopeError('invalid_argument', '接管动作必须是 acquire / release / halt / resume / close / step / breakpoint_temp_set / run_to_breakpoint', {
        stage: 'validate', executed: false, details: { reason: 'takeover-op-invalid' },
      });
    }
    const requestId = textOf(source.requestId);
    if (requestId === null) {
      return debugEnvelopeError('invalid_argument', '接管动作必须提供 requestId', {
        stage: 'validate', executed: false, details: { reason: 'request-id-required' },
      });
    }
    const requestedHandoffId = textOf(source.handoffId);
    const measurementPoint = textOf(source.measurementPoint);
    const measurementIntent = textOf(source.measurementIntent);
    const requestedAddress = textOf(source.address);
    const requestedLength = Number.isInteger(source.length) ? source.length : 4;
    const waitTimeoutMs = Number.isInteger(source.waitTimeoutMs) ? source.waitTimeoutMs : null;
    for (const [field, value] of [
      ['handoffId', source.handoffId],
      ['measurementPoint', source.measurementPoint],
      ['measurementIntent', source.measurementIntent],
      ['address', source.address],
    ]) {
      if (value !== undefined && textOf(value) === null) {
        return debugEnvelopeError('invalid_argument', `${field} 必须是非空字符串`, {
          stage: 'validate', executed: false, details: { reason: 'takeover-param-invalid', field },
        });
      }
    }
    if (source.length !== undefined && ![2, 4].includes(source.length)) {
      return debugEnvelopeError('invalid_argument', 'length 必须是 2 或 4', {
        stage: 'validate', executed: false, details: { reason: 'takeover-param-invalid', field: 'length' },
      });
    }
    const scoped = scopeOf(ctx, source);
    if (scoped.failure !== undefined) return scoped.failure;
    const scope = scoped.scope;
    const auditCtx = { ...ctx, scope };

    const sessionId = textOf(source.sessionId);
    const generation = Number.isInteger(source.generation) ? source.generation : null;
    if (sessionId === null || generation === null || generation < 1) {
      return debugEnvelopeError('invalid_argument', '接管必须绑定 sessionId 与 generation', {
        stage: 'validate', executed: false, details: { reason: 'takeover-binding-required' },
      });
    }
    let record = sessions.get(sessionId) ?? null;
    if (record === null) {
      record = [...sessions.values()].find((candidate) => (
        candidate.workspaceDevSessionId === sessionId || candidate.devSessionId === sessionId
      )) ?? null;
    }
    if (record === null) {
      recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'stale_session', {
        sessionId, deviceId: null, reason: 'takeover-stale', stage: 'validate', requestId,
      });
      return debugEnvelopeError('stale_session', '调试会话已结束或不存在，请刷新后重新确认', {
        stage: 'validate', executed: false,
        details: { reason: 'takeover-stale', sessionId, generation },
      });
    }
    if (record.projectKey !== scope.projectKey) {
      return debugEnvelopeError('permission_denied', '调试会话不属于当前项目', {
        stage: 'authorize', executed: false,
        details: { reason: 'session-project-mismatch', sessionId },
      });
    }
    if (record.generation !== generation) {
      recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'stale_session', {
        sessionId: record.session.sessionId, deviceId: record.deviceId, reason: 'takeover-stale',
        stage: 'validate', requestId,
      });
      return debugEnvelopeError('stale_session', '代次已变化，请重新确认接管', {
        stage: 'validate', executed: false,
        details: { reason: 'takeover-stale', sessionId, generation, currentGeneration: record.generation },
      });
    }
    if (record.session.state !== 'open') {
      return debugEnvelopeError('stale_session', '调试会话已结束', {
        stage: 'validate', executed: false,
        details: { reason: 'session-closed', sessionId, generation },
      });
    }
    const registryProblem = registryIdentityProblem(record);
    if (registryProblem !== null) {
      return debugEnvelopeError('stale_session', '调试通道身份或代次已变化，请刷新后重新确认', {
        stage: 'validate', executed: false,
        details: { reason: registryProblem, sessionId, generation },
      });
    }
    // 旧接管若与当前代次不匹配，直接失效；不沿用旧授权。
    if (record.takeover !== null && activeTakeoverOf(record) === null) record.takeover = null;

    // 已交还的 handoffId 幂等去重/跨代次与错任务拒绝：重复 release 消息直接回原交接摘要，
    // 绑定到其它代次/项目/会话的 handoffId 一律拒绝，不重放交还。
    const archivedHandoff = requestedHandoffId === null ? null : (handoffArchive.get(requestedHandoffId) ?? null);
    if (archivedHandoff !== null) {
      if (archivedHandoff.projectKey !== scope.projectKey) {
        return debugEnvelopeError('permission_denied', 'handoffId 不属于当前项目', {
          stage: 'authorize', executed: false,
          details: { reason: 'handoff-project-mismatch', handoffId: requestedHandoffId },
        });
      }
      if (archivedHandoff.generation !== record.generation) {
        recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'stale_session', {
          sessionId: record.session.sessionId, deviceId: record.deviceId, reason: 'handoff-stale',
          stage: 'validate', requestId,
        });
        return debugEnvelopeError('stale_session', 'handoffId 属于旧代次，请勿重放', {
          stage: 'validate', executed: false,
          details: {
            reason: 'handoff-stale',
            handoffId: requestedHandoffId,
            handoffGeneration: archivedHandoff.generation,
            currentGeneration: record.generation,
          },
        });
      }
      if (archivedHandoff.sessionId !== record.session.sessionId) {
        return debugEnvelopeError('request_conflict', 'handoffId 已绑定到其它调试任务', {
          stage: 'validate', executed: false,
          details: { reason: 'handoff-session-mismatch', handoffId: requestedHandoffId },
        });
      }
      if (op === 'release') return archivedHandoff.result;
      return debugEnvelopeError('request_conflict', 'handoffId 对应的交接已完成，不能重复用于新操作', {
        stage: 'validate', executed: false,
        details: { reason: 'handoff-consumed', handoffId: requestedHandoffId },
      });
    }

    const currentTakeover = activeTakeoverOf(record);
    if (currentTakeover !== null) {
      const activeHandoffId = textOf(currentTakeover.handoffId);
      if (requestedHandoffId !== null && activeHandoffId !== null && requestedHandoffId !== activeHandoffId) {
        return debugEnvelopeError('request_conflict', 'handoffId 与当前接管不一致', {
          stage: 'validate', executed: false,
          details: { reason: 'handoff-mismatch', expected: activeHandoffId, received: requestedHandoffId },
        });
      }
      if (op === 'acquire') {
        if (measurementPoint !== null && textOf(currentTakeover.measurement?.point) !== null
          && measurementPoint !== currentTakeover.measurement.point) {
          return debugEnvelopeError('request_conflict', '测点与当前接管记录不一致', {
            stage: 'validate', executed: false,
            details: { reason: 'measurement-mismatch', field: 'measurementPoint' },
          });
        }
        if (measurementIntent !== null && textOf(currentTakeover.measurement?.intent) !== null
          && measurementIntent !== currentTakeover.measurement.intent) {
          return debugEnvelopeError('request_conflict', '测量意图与当前接管记录不一致', {
            stage: 'validate', executed: false,
            details: { reason: 'measurement-mismatch', field: 'measurementIntent' },
          });
        }
      }
    }

    const targetKey = `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}:human-takeover:${op}`;
    const baseParams = {
      op,
      sessionId: record.session.sessionId,
      generation: record.generation,
      ...requestedHandoffId === null ? {} : { handoffId: requestedHandoffId },
      ...measurementPoint === null ? {} : { measurementPoint },
      ...measurementIntent === null ? {} : { measurementIntent },
      ...requestedAddress === null ? {} : { address: requestedAddress },
      ...source.length === undefined ? {} : { length: source.length },
      ...waitTimeoutMs === null ? {} : { waitTimeoutMs },
    };
    const idempotency = {
      ctx: auditCtx, projectKey: scope.projectKey, targetKey, requestId, params: baseParams,
    };
    const requireTakeover = () => {
      if (activeTakeoverOf(record) !== null) return null;
      return debugEnvelopeError('permission_denied', '请先主动接管该调试会话', {
        stage: 'authorize', executed: false,
        details: { reason: 'takeover-required', sessionId: record.session.sessionId, generation: record.generation },
      });
    };
    const controlTargetProblem = () => {
      if (!active) return disabledFailure();
      const closing = closingProblem(record);
      if (closing !== null) return closing;
      const link = linkEvidenceOf(record);
      if (link?.state === 'offline') {
        return debugEnvelopeError('disconnected', '链路离线，CPU 控制不可用', {
          stage: 'preflight', executed: false, retryable: true,
          details: { reason: 'link-offline', sessionId: record.session.sessionId, generation: record.generation },
        });
      }
      if (record.lastCores?.[0]?.stale === true) {
        return debugEnvelopeError('busy', 'CPU 状态陈旧，请等待状态刷新', {
          stage: 'preflight', executed: false, retryable: true,
          details: { reason: 'state-stale', sessionId: record.session.sessionId, generation: record.generation },
        });
      }
      return null;
    };
    const takeoverEnvelope = (value, observation = null) => {
      const currentObservation = observation ?? debugSessionObservationOf(record);
      return {
        ...value,
        sessionId: record.session.sessionId,
        generation: record.generation,
        takeover: currentObservation.takeover,
        observation: currentObservation,
        source: 'real',
        simulated: false,
      };
    };
    /**
     * 接管期临时断点统一分配入口：breakpoint_temp_set 与 run_to_breakpoint 共用，
     * 保证同地址去重、原有断点保护、数量上限、适配器下发与台账登记口径一致。
     */
    const allocateTemporaryBreakpoint = async ({ address, length, reuseOriginal = false }) => {
      const normalized = address.toLowerCase();
      const tempState = takeoverTempStateOf(record);
      const existing = [...tempState.active.values()].find((item) => item.address === normalized);
      if (existing !== undefined) {
        if (source.length !== undefined && existing.length !== length) {
          return {
            failure: debugEnvelopeError('request_conflict', '同一临时断点地址的 length 不一致', {
              stage: 'validate', executed: false,
              details: { reason: 'temp-breakpoint-length-mismatch', address: normalized, existingLength: existing.length },
            }),
          };
        }
        return { breakpoint: existing, alreadySet: true, temporary: true, tempState };
      }
      const original = [...record.breakpoints.values()].find((item) => item.address === normalized);
      if (original !== undefined) {
        if (reuseOriginal) {
          return { breakpoint: { ...original, temporary: false }, alreadySet: true, temporary: false, tempState };
        }
        return {
          failure: debugEnvelopeError('busy', `原有断点已占用 ${normalized}，临时断点不覆盖原有断点`, {
            stage: 'preflight', executed: false,
            details: { reason: 'breakpoint-exists', address: normalized, originalHandle: original.handle },
          }),
        };
      }
      if (record.breakpoints.size + tempState.active.size >= DEBUG_LIMITS.maxBreakpointsOwned) {
        return {
          failure: debugEnvelopeError('busy', '自有断点数量达到上限', {
            stage: 'preflight', executed: false,
            details: {
              reason: 'owned-limit',
              limit: DEBUG_LIMITS.maxBreakpointsOwned,
              originalBreakpoints: record.breakpoints.size,
              temporaryBreakpoints: tempState.active.size,
            },
          }),
        };
      }
      const reply = await executeCancellable(record, {
        method: 'breakpoint-set',
        params: { address: normalized, length, type: 'hw' },
        operationId: textOf(ctx?.operationId),
        signal: ctx?.signal ?? null,
        timeoutMs: requestTimeoutMs,
      }, ctx);
      if (reply?.ok !== true) return { failure: mapFailure(reply, { stage: 'breakpoint', executed: true }) };
      const handle = `tbp-${++record.takeoverBreakpointSeq}`;
      const breakpoint = {
        handle,
        kind: 'breakpoint',
        temporary: true,
        address: normalized,
        length,
        type: 'hw',
        owner: identityOf(ctx),
        createdAt: now(),
        handoffId: activeTakeoverOf(record)?.handoffId ?? null,
      };
      tempState.active.set(handle, breakpoint);
      tempState.created.push(breakpoint);
      return { breakpoint, alreadySet: false, temporary: true, tempState };
    };

    if (op === 'acquire') {
      if (record.closing === true || record.session.state === 'closing') {
        return debugEnvelopeError('stale_session', '会话正在关闭，不能接管', {
          stage: 'validate', executed: false,
          details: { reason: 'session-closing', sessionId: record.session.sessionId, generation: record.generation },
        });
      }
      return idempotent({
        ...idempotency,
        action: DEBUG_TOOL_ACTIONS.debug_session,
        run: async () => {
          if (activeTakeoverOf(record) === null) {
            const handoffId = requestedHandoffId
              ?? `handoff-${record.session.sessionId}-g${record.generation}-${++handoffSequence}`;
            record.takeover = Object.freeze({
              active: true,
              actor: 'human',
              kind: 'shell',
              sessionId: record.session.sessionId,
              generation: record.generation,
              handoffId,
              measurement: Object.freeze({
                point: measurementPoint,
                intent: measurementIntent,
              }),
              acquiredAt: now(),
            });
            // 新接管重置临时断点台账与旧清理归属；原 Agent 断点台账保持不动。
            clearTakeoverCleanupOwnership(record);
            record.takeoverTemporaryBreakpoints = new Map();
            record.takeoverTemporaryCreated = [];
            record.takeoverTemporaryRemoved = [];
          }
          const activeState = activeTakeoverOf(record);
          recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_session, 'succeeded', null, {
            sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
            reason: 'takeover-acquire', stage: 'complete', requestId,
          });
          mark(record, DEBUG_TOOL_ACTIONS.debug_session, 'succeeded', textOf(ctx?.operationId), { reason: 'takeover-acquire' });
          const observation = debugSessionObservationOf(record);
          syncDebugStateEvent(record, { cause: 'takeover', observation });
          return debugEnvelopeOk(takeoverEnvelope({
            action: 'acquire',
            operationId: textOf(ctx?.operationId),
            takeoverActive: true,
            handoffId: activeState?.handoffId ?? null,
            measurementPoint: activeState?.measurement?.point ?? null,
            measurementIntent: activeState?.measurement?.intent ?? null,
            measurement: {
              point: activeState?.measurement?.point ?? null,
              intent: activeState?.measurement?.intent ?? null,
            },
            acquiredAt: activeState?.acquiredAt ?? null,
            observedAt: now(),
          }, observation));
        },
      });
    }

    if (op === 'release') {
      return idempotent({
        ...idempotency,
        action: DEBUG_TOOL_ACTIONS.debug_session,
        run: async () => {
          const required = requireTakeover();
          if (required !== null) return required;
          const activeTakeover = activeTakeoverOf(record);
          const handoffId = textOf(activeTakeover?.handoffId)
            ?? requestedHandoffId
            ?? `handoff-${record.session.sessionId}-g${record.generation}-${++handoffSequence}`;
          if (requestedHandoffId !== null && requestedHandoffId !== handoffId) {
            return debugEnvelopeError('request_conflict', 'handoffId 与当前接管不一致', {
              stage: 'validate', executed: false,
              details: { reason: 'handoff-mismatch', expected: handoffId, received: requestedHandoffId },
            });
          }
          const tempState = takeoverTempStateOf(record);
          // 清理前归属快照：同一次停机现场跨部分清理失败重试保留（即使命中的临时
          // 断点已从 active 移除）；实际删除只处理 active 中仍 pending 的断点。
          const ownership = takeoverCleanupOwnershipFor(record, tempState);
          // 历史 PC 只作为单列标注为旧的参考值，绝不用于本次读数或断点命中推断。
          const historicalPc = typeof record.lastPc === 'string' && record.lastPc !== ''
            ? record.lastPc
            : null;
          const cleanupErrors = [];
          // 只清理本次接管创建的临时断点；record.breakpoints 中的原有断点原样保留。
          for (const breakpoint of [...tempState.active.values()]) {
            let reply;
            try {
              reply = await executeCancellable(record, {
                method: 'breakpoint-remove',
                params: { address: breakpoint.address },
                operationId: textOf(ctx?.operationId),
                signal: ctx?.signal ?? null,
                timeoutMs: requestTimeoutMs,
              }, ctx);
            } catch (error) {
              reply = { ok: false, error: { details: { reason: 'remove-threw', cause: error?.message ?? null } } };
            }
            if (reply?.ok === true && reply.value?.stillListed === false) {
              tempState.active.delete(breakpoint.handle);
              tempState.removed.push(breakpoint);
            } else {
              const reason = reply?.ok === true
                ? (reply.value?.stillListed === true ? 'breakpoint-still-listed' : 'breakpoint-verification-missing')
                : (reply?.error?.details?.reason ?? 'remove-failed');
              cleanupErrors.push({
                kind: 'takeover-breakpoint',
                handle: breakpoint.handle,
                address: breakpoint.address,
                temporary: true,
                reason,
              });
            }
          }
          if (cleanupErrors.length > 0) {
            const pending = [...tempState.active.values()].map((item) => ({
              ...breakpointSummaryOf(item),
              temporary: true,
            }));
            recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_session, 'failed', 'state_unknown', {
              sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
              reason: 'takeover-cleanup-failed', stage: 'release', requestId,
            });
            mark(record, DEBUG_TOOL_ACTIONS.debug_session, 'failed', textOf(ctx?.operationId), { reason: 'takeover-cleanup-failed' });
            return debugEnvelopeError('state_unknown', `交还前清理本次临时断点未完成核验（${cleanupErrors.length} 项）`, {
              stage: 'cleanup', executed: true, reference: handoffId,
              details: {
                reason: 'takeover-cleanup-failed',
                handoffId,
                cleanupErrors,
                pendingTemporaryBreakpoints: pending,
              },
              next: 'inspect the target state and repair the residual temporary breakpoints by handle/address before retrying release',
            });
          }

          // 回读 CPU/PC：只读 state，绝不自动 resume。本次 PC 仅来自本次成功回读的
          // halted 核；离线/读取失败/运行中一律为 null，历史 PC 单独以 stale 列出。
          let readback;
          const link = linkEvidenceOf(record);
          if (link?.state === 'offline') {
            readback = {
              ok: false,
              source: 'recorded',
              state: record.lastCores?.[0]?.state ?? 'unknown',
              pc: null,
              reason: 'link-offline',
            };
          } else {
            const reply = await executeCancellable(record, {
              method: 'state',
              operationId: textOf(ctx?.operationId),
              signal: ctx?.signal ?? null,
              timeoutMs: requestTimeoutMs,
            }, ctx);
            if (reply?.ok === true) {
              const cores = Array.isArray(reply.value?.cores) ? reply.value.cores : [];
              const core0 = cores.find((core) => core?.core === 0) ?? null;
              const state = typeof core0?.state === 'string' && core0.state !== '' ? core0.state : 'unknown';
              const freshPc = state === 'halted' && typeof core0?.pc === 'string' && core0.pc !== ''
                ? core0.pc
                : null;
              const previous = record.lastCores?.[0]?.state ?? 'unknown';
              if (state !== 'unknown') {
                if (freshPc !== null) record.lastPc = freshPc;
                recordHaltTransition(record, {
                  before: previous,
                  after: state,
                  pc: freshPc,
                  source: 'takeover-release-readback',
                  ownership,
                });
                updateCore(record, 0, state, state === 'halted' || state === 'running' ? {} : { reason: 'state-unknown' });
              }
              readback = {
                ok: true,
                source: DEBUG_OPENOCD_SOURCE,
                state,
                pc: freshPc,
                ...state === 'halted' && freshPc === null ? { pcUnavailable: true } : {},
              };
            } else {
              readback = {
                ok: false,
                source: 'recorded',
                state: record.lastCores?.[0]?.state ?? 'unknown',
                pc: null,
                reason: reply?.error?.details?.reason ?? 'state-read-failed',
              };
            }
          }
          const cpuState = typeof readback.state === 'string' && readback.state !== '' ? readback.state : 'unknown';
          const pc = typeof readback.pc === 'string' && readback.pc !== '' ? readback.pc : null;
          const halted = cpuState === 'halted';
          const stop = halted ? (record.stop ?? null) : null;
          const stopReason = halted ? (stop?.reason ?? 'halted') : null;
          const stopId = halted ? (stop?.stopId ?? null) : null;
          const stopEvent = stop === null
            ? null
            : ([...(record.stopEvents ?? [])].reverse()
              .find((event) => event.stopId === stop.stopId) ?? null);
          const stopHit = stopEvent === null ? null : {
            reason: stopEvent.reason ?? stop.reason,
            ...typeof stopEvent.handle === 'string' && stopEvent.handle !== '' ? { handle: stopEvent.handle } : {},
            ...typeof stopEvent.address === 'string' && stopEvent.address !== '' ? { address: stopEvent.address } : {},
            ...stopEvent.temporary === true ? { temporary: true } : {},
          };
          const historicalPcInfo = historicalPc === null ? null : {
            pc: historicalPc,
            stale: true,
            source: 'recorded',
            superseded: pc !== null,
            reason: pc === null ? 'no-fresh-pc-readback' : 'previous-last-known-pc',
          };
          const cpu = {
            state: cpuState,
            halted,
            source: readback.source,
            observedAt: now(),
            ...readback.ok === true ? {} : { stale: true, reason: readback.reason ?? 'readback-unavailable' },
          };
          const originalPreserved = [...record.breakpoints.values()].map(breakpointSummaryOf);
          const temporaryAdded = tempState.created.map((item) => ({ ...breakpointSummaryOf(item), temporary: true }));
          const temporaryRemoved = tempState.removed.map((item) => ({ ...breakpointSummaryOf(item), temporary: true }));
          const remainingTemporary = [...tempState.active.values()].map((item) => ({ ...breakpointSummaryOf(item), temporary: true }));
          const breakpointDiff = {
            added: temporaryAdded,
            removed: temporaryRemoved,
            temporaryAdded,
            temporaryRemoved,
            originalPreserved,
            preserved: originalPreserved,
            remainingTemporary,
            changed: temporaryAdded.length > 0 || temporaryRemoved.length > 0,
            preservedOriginal: true,
            counts: {
              added: temporaryAdded.length,
              removed: temporaryRemoved.length,
              preserved: originalPreserved.length,
              remainingTemporary: remainingTemporary.length,
            },
          };
          const measurement = {
            point: textOf(activeTakeover?.measurement?.point) ?? measurementPoint ?? null,
            intent: textOf(activeTakeover?.measurement?.intent) ?? measurementIntent ?? null,
          };
          const delivery = {
            agentTaskNotified: false,
            imageUploaded: false,
            capabilities: { notifyAgentTask: false, uploadImage: false },
            reason: 'host-capability-unavailable',
            degradation: 'manual-paste-and-manual-continuation',
            manualPasteBackRequired: true,
            manualContinuationRequired: true,
            message: 'Host 无原 Agent 任务通知与图片上传能力：原 Agent 任务未通知、图片未上传；请人工将本交接摘要与图片贴回原聊天并手动续接原任务。',
          };
          const continuation = {
            mode: 'manual',
            reason: 'host-no-notify-or-image-capability',
            manualPasteBackRequired: true,
            manualResumeRequired: true,
          };
          const handoff = {
            handoffId,
            sessionId: record.session.sessionId,
            generation: record.generation,
            projectKey: record.projectKey,
            requestId,
            operationId: textOf(ctx?.operationId),
            stopId,
            cpu,
            cpuState,
            pc,
            historicalPc: historicalPcInfo,
            hit: stopHit,
            stop: stop === null ? { stopId: null, reason: null, owner: null, at: null, pc } : {
              stopId: stop.stopId,
              reason: stop.reason,
              owner: stop.owner ?? null,
              at: stop.at ?? null,
              pc,
              ...stopHit === null ? {} : {
                ...typeof stopHit.handle === 'string' ? { handle: stopHit.handle } : {},
                ...typeof stopHit.address === 'string' ? { address: stopHit.address } : {},
                ...stopHit.temporary === true ? { temporary: true } : {},
              },
            },
            stopReason,
            breakpointDiff,
            measurement,
            measurementPoint: measurement.point,
            measurementIntent: measurement.intent,
            agentTaskNotified: false,
            imageUploaded: false,
            delivery,
            continuation,
            readback: {
              ok: readback.ok === true,
              source: readback.source,
              state: readback.state,
              pc: readback.pc ?? null,
              ...readback.pcUnavailable === true ? { pcUnavailable: true } : {},
              ...readback.reason === undefined ? {} : { reason: readback.reason },
            },
            createdAt: now(),
            observedAt: now(),
          };
          record.takeover = null;
          clearTakeoverCleanupOwnership(record);
          record.takeoverTemporaryBreakpoints = new Map();
          record.takeoverTemporaryCreated = [];
          record.takeoverTemporaryRemoved = [];
          recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_session, 'succeeded', null, {
            sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
            stopId, reason: 'takeover-release', stage: 'complete', requestId,
          });
          mark(record, DEBUG_TOOL_ACTIONS.debug_session, 'succeeded', textOf(ctx?.operationId), { reason: 'takeover-release' });
          const observation = debugSessionObservationOf(record);
          syncDebugStateEvent(record, { cause: 'takeover', observation });
          const result = debugEnvelopeOk(takeoverEnvelope({
            action: 'release',
            operationId: textOf(ctx?.operationId),
            takeoverActive: false,
            handoffId,
            handoff,
            pc: handoff.pc,
            historicalPc: handoff.historicalPc,
            measurementPoint: handoff.measurementPoint,
            measurementIntent: handoff.measurementIntent,
            agentTaskNotified: false,
            imageUploaded: false,
            delivery,
            continuation,
            observedAt: now(),
          }, observation));
          rememberHandoff({
            handoffId,
            projectKey: scope.projectKey,
            sessionId: record.session.sessionId,
            generation: record.generation,
            result,
          });
          return result;
        },
      });
    }

    if (op === 'halt' || op === 'resume') {
      const required = requireTakeover();
      if (required !== null) return required;
      const targetProblem = controlTargetProblem();
      if (targetProblem !== null) return targetProblem;
      return idempotent({
        ...idempotency,
        action: DEBUG_TOOL_ACTIONS.debug_control,
        run: async () => {
          if (op === 'halt') {
            const reply = await executeCancellable(record, {
              method: 'halt', operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs,
            }, ctx);
            if (reply?.ok !== true) return mapFailure(reply, { stage: 'halt', executed: true });
            const before = typeof reply.value?.before === 'string' && reply.value.before !== ''
              ? reply.value.before
              : (record.lastCores?.[0]?.state ?? 'unknown');
            if (reply.value?.changed === true) {
              recordStop(record, nextStop('manual_halt', 'manual', 0, {
                before, after: 'halted', haltedByUs: true,
              }), { reason: 'manual_halt' });
            }
            updateCore(record, 0, 'halted');
            recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
              sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
              stopId: record.stop?.stopId ?? null, core: 0, reason: 'halt', stage: 'complete', requestId,
            });
            mark(record, 'debug.control.halt', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
            return debugEnvelopeOk(takeoverEnvelope({
              action: 'halt', operationId: textOf(ctx?.operationId), core: 0,
              changed: reply.value?.changed === true,
              alreadyHalted: reply.value?.alreadyHalted === true,
              before, after: 'halted', stopId: record.stop?.stopId ?? null,
              observedAt: now(),
            }));
          }
          // 恢复运行会离开旧停机现场，旧清理归属立即失效。
          clearTakeoverCleanupOwnership(record);
          const before = record.lastCores?.[0]?.state ?? 'unknown';
          const reply = await executeCancellable(record, {
            method: 'resume', operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs,
          }, ctx);
          if (reply?.ok !== true) return mapFailure(reply, { stage: 'resume', executed: true });
          if (reply.value?.state === 'halted') {
            // 本次 resume 停止原因只按本次回读的 PC 判断，不回退历史 lastPc。
            const pc = typeof reply.value?.pc === 'string' && reply.value.pc !== '' ? reply.value.pc : null;
            const hit = haltReasonFor(record, pc);
            const stop = nextStop(hit.reason, 'hardware', 0, { before, after: 'halted', haltedByUs: false });
            recordStop(record, stop, { reason: hit.reason, source: 'resume', pc, ...hit });
            updateCore(record, 0, 'halted');
            if (pc !== null) record.lastPc = pc;
            recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_control,
              hit.reason === 'halted' ? 'failed' : 'succeeded',
              hit.reason === 'halted' ? 'state_unknown' : null, {
                sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
                stopId: stop.stopId, core: 0, reason: 'resume-halted', stage: 'verify_resume', requestId,
              });
            mark(record, 'debug.control.resume', hit.reason === 'halted' ? 'failed' : 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
            if (hit.reason === 'halted') {
              return debugEnvelopeError('state_unknown', 'resume 后目标 halted，原因未知', {
                stage: 'verify_resume', executed: true, reference: stop.stopId,
                details: { reason: 'halted-unknown', before, pc },
                action: 'resume', changed: true, after: 'halted', stopId: stop.stopId,
                source: 'real', simulated: false,
              });
            }
            return debugEnvelopeOk(takeoverEnvelope({
              action: 'resume', operationId: textOf(ctx?.operationId), core: 0,
              changed: reply.value?.changed === true,
              alreadyRunning: false,
              after: 'halted', stopId: stop.stopId,
              hit, warning: 'resume-halted-by-debug-event',
              observedAt: now(),
            }));
          }
          updateCore(record, 0, 'running');
          if (record.stop?.cores?.[0] !== undefined) record.stop.cores[0].after = 'running';
          mark(record, 'debug.control.resume', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
          recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
            sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
            stopId: record.stop?.stopId ?? null, core: 0, reason: 'resume', stage: 'complete', requestId,
          });
          return debugEnvelopeOk(takeoverEnvelope({
            action: 'resume', operationId: textOf(ctx?.operationId), core: 0,
            changed: reply.value?.changed === true,
            alreadyRunning: reply.value?.alreadyRunning === true,
            after: 'running', stopId: record.stop?.stopId ?? null,
            observedAt: now(),
          }));
        },
      });
    }

    if (op === 'breakpoint_temp_set') {
      const required = requireTakeover();
      if (required !== null) return required;
      const targetProblem = controlTargetProblem();
      if (targetProblem !== null) return targetProblem;
      const address = requestedAddress;
      if (address === null) {
        return debugEnvelopeError('invalid_argument', '临时断点必须提供 address', {
          stage: 'validate', executed: false,
          details: { reason: 'breakpoint-address-invalid', problem: 'address is required' },
        });
      }
      const length = requestedLength;
      const problem = breakpointAddressProblem(address, length);
      if (problem !== null) {
        return debugEnvelopeError('invalid_argument', `断点地址无效：${problem}`, {
          stage: 'validate', executed: false,
          details: { reason: 'breakpoint-address-invalid', problem },
        });
      }
      const normalized = address.toLowerCase();
      return idempotent({
        ...idempotency,
        action: DEBUG_TOOL_ACTIONS.debug_control,
        run: async () => {
          const allocated = await allocateTemporaryBreakpoint({ address: normalized, length });
          if (allocated.failure !== undefined) return allocated.failure;
          const breakpoint = allocated.breakpoint;
          const tempState = allocated.tempState;
          if (allocated.alreadySet === true) {
            return debugEnvelopeOk(takeoverEnvelope({
              action: 'breakpoint_temp_set',
              operationId: textOf(ctx?.operationId),
              handle: breakpoint.handle,
              address: normalized,
              length,
              type: 'hw',
              temporary: true,
              alreadySet: true,
              temporaryBreakpoints: tempState.active.size,
              originalBreakpoints: record.breakpoints.size,
              originalPreserved: true,
              observedAt: now(),
            }));
          }
          recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
            sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
            core: 0, reason: 'takeover-breakpoint-set', stage: 'complete', requestId,
          });
          mark(record, 'debug.control.breakpoint_set', 'succeeded', textOf(ctx?.operationId), { reason: 'takeover-breakpoint-set' }, identityOf(ctx));
          return debugEnvelopeOk(takeoverEnvelope({
            action: 'breakpoint_temp_set',
            operationId: textOf(ctx?.operationId),
            handle: breakpoint.handle,
            address: normalized,
            length,
            type: 'hw',
            temporary: true,
            alreadySet: false,
            slots: { used: record.breakpoints.size + tempState.active.size, total: 'unknown', observedAccepted: 6 },
            temporaryBreakpoints: tempState.active.size,
            originalBreakpoints: record.breakpoints.size,
            originalPreserved: true,
            observedAt: now(),
          }));
        },
      });
    }

    if (op === 'step') {
      const required = requireTakeover();
      if (required !== null) return required;
      const targetProblem = controlTargetProblem();
      if (targetProblem !== null) return targetProblem;
      return idempotent({
        ...idempotency,
        action: DEBUG_TOOL_ACTIONS.debug_control,
        run: async () => {
          // 单步进入新停机现场，旧清理归属立即失效（成功时 recordStop 也会清）。
          clearTakeoverCleanupOwnership(record);
          const reply = await executeCancellable(record, {
            method: 'step',
            operationId: textOf(ctx?.operationId),
            signal: ctx?.signal ?? null,
            timeoutMs: requestTimeoutMs,
          }, ctx);
          if (reply?.ok !== true) {
            return mapFailure(reply, { stage: 'step', executed: true, reference: textOf(ctx?.operationId) });
          }
          const value = reply.value ?? {};
          const beforePc = typeof value.beforePc === 'string' ? value.beforePc : null;
          const afterPc = typeof value.afterPc === 'string' ? value.afterPc : null;
          const stop = nextStop('step', 'host-step', 0, { before: 'halted', after: 'halted', haltedByUs: false });
          recordStop(record, stop, { reason: 'step', pc: afterPc, source: 'takeover-step' });
          updateCore(record, 0, 'halted');
          if (afterPc !== null) record.lastPc = afterPc;
          const tempState = takeoverTempStateOf(record);
          recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
            sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
            stopId: stop.stopId, core: 0, reason: 'takeover-step', stage: 'complete', requestId,
          });
          mark(record, 'debug.control.step', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
          return debugEnvelopeOk(takeoverEnvelope({
            action: 'step',
            operationId: textOf(ctx?.operationId),
            core: 0,
            level: 'instruction',
            beforePc,
            afterPc,
            changed: value.changed === true,
            after: 'halted',
            stopId: stop.stopId,
            stopReason: 'step',
            pc: afterPc,
            temporaryBreakpoints: tempState.active.size,
            observedAt: now(),
          }));
        },
      });
    }

    if (op === 'run_to_breakpoint') {
      const required = requireTakeover();
      if (required !== null) return required;
      const targetProblem = controlTargetProblem();
      if (targetProblem !== null) return targetProblem;
      const normalizedRequested = requestedAddress === null ? null : requestedAddress.toLowerCase();
      if (normalizedRequested !== null) {
        const problem = breakpointAddressProblem(normalizedRequested, requestedLength);
        if (problem !== null) {
          return debugEnvelopeError('invalid_argument', `断点地址无效：${problem}`, {
            stage: 'validate', executed: false,
            details: { reason: 'breakpoint-address-invalid', problem },
          });
        }
      }
      return idempotent({
        ...idempotency,
        action: DEBUG_TOOL_ACTIONS.debug_control,
        run: async () => {
          const tempState = takeoverTempStateOf(record);
          let target = null;
          if (normalizedRequested !== null) {
            const allocated = await allocateTemporaryBreakpoint({
              address: normalizedRequested,
              length: requestedLength,
              reuseOriginal: true,
            });
            if (allocated.failure !== undefined) return allocated.failure;
            target = allocated.breakpoint;
          } else if (tempState.active.size === 0) {
            return debugEnvelopeError('invalid_argument', '运行至断点前需先设置临时断点或提供 address', {
              stage: 'validate', executed: false,
              details: { reason: 'temp-breakpoint-required' },
            });
          }
          // 运行至断点会离开旧停机现场，旧清理归属立即失效（新 stop 也会清）。
          clearTakeoverCleanupOwnership(record);
          const before = record.lastCores?.[0]?.state ?? 'unknown';
          const reply = await executeCancellable(record, {
            method: 'resume',
            params: {
              waitForHalt: true,
              ...waitTimeoutMs === null ? {} : { waitTimeoutMs },
            },
            operationId: textOf(ctx?.operationId),
            signal: ctx?.signal ?? null,
            timeoutMs: requestTimeoutMs,
          }, ctx);
          if (reply?.ok !== true) {
            if (reply?.error?.details?.reason === 'run-to-breakpoint-timeout') {
              updateCore(record, 0, 'running');
              if (record.stop?.cores?.[0] !== undefined) record.stop.cores[0].after = 'running';
              return debugEnvelopeError('timeout', '运行至断点超时，目标仍可能在运行', {
                stage: 'verify_resume', executed: true, retryable: true,
                reference: textOf(ctx?.operationId),
                details: reply.error.details,
              });
            }
            return mapFailure(reply, { stage: 'run_to_breakpoint', executed: true, reference: textOf(ctx?.operationId) });
          }
          if (reply.value?.state !== 'halted') {
            updateCore(record, 0, 'running');
            if (record.stop?.cores?.[0] !== undefined) record.stop.cores[0].after = 'running';
            return debugEnvelopeError('state_unknown', '运行至断点后未确认目标 halted', {
              stage: 'verify_resume', executed: true,
              reference: textOf(ctx?.operationId),
              details: { reason: 'run-to-breakpoint-unconfirmed', after: reply.value?.state ?? 'unknown' },
            });
          }
          // 本次停止原因只按本次回读的 PC 判断，绝不回退历史 lastPc 推断命中。
          const pc = typeof reply.value?.pc === 'string' && reply.value.pc !== '' ? reply.value.pc : null;
          const hit = haltReasonFor(record, pc);
          const stop = nextStop(hit.reason, 'hardware', 0, { before, after: 'halted', haltedByUs: false });
          recordStop(record, stop, { reason: hit.reason, source: 'takeover-run-to-breakpoint', pc, ...hit });
          updateCore(record, 0, 'halted');
          if (pc !== null) record.lastPc = pc;
          const targetRequested = normalizedRequested !== null;
          const hitAddress = typeof hit.address === 'string' ? hit.address.toLowerCase() : null;
          const pcNormalized = typeof pc === 'string' ? pc.toLowerCase() : null;
          // 指定地址时仅真实命中该地址（且 PC 一致）才算到达；未指定地址时也必须
          // 确实命中自有断点，watchpoint_or_halt/原因未知不算到达。
          const targetReached = targetRequested
            ? hit.reason === 'breakpoint_hit'
              && hitAddress === normalizedRequested
              && pcNormalized === normalizedRequested
            : hit.reason === 'breakpoint_hit';
          const targetSummary = target === null ? null : breakpointSummaryOf(target);
          recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_control,
            targetReached ? 'succeeded' : 'failed', targetReached ? null : 'state_unknown', {
              sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
              stopId: stop.stopId, core: 0, reason: 'takeover-run-to-breakpoint', stage: 'verify_resume', requestId,
            });
          mark(record, 'debug.control.resume', targetReached ? 'succeeded' : 'failed', textOf(ctx?.operationId), null, identityOf(ctx));
          if (!targetReached) {
            const missedTarget = targetRequested && hit.reason === 'breakpoint_hit';
            const missReason = missedTarget
              ? 'run-to-breakpoint-target-missed'
              : (hit.reason === 'halted' ? 'halted-unknown' : 'run-to-breakpoint-unmatched-stop');
            const message = missedTarget
              ? '运行至断点前已停在其它停止点，未到达指定断点；已保留真实停机现场，未自动继续'
              : (hit.reason === 'halted'
                ? '运行至断点后目标 halted，但未匹配已知断点'
                : '运行至断点后目标 halted，但停止原因不确定或未命中断点；已保留真实停机现场，未自动继续');
            return debugEnvelopeError('state_unknown', message, {
              stage: 'verify_resume', executed: true, reference: stop.stopId,
              details: {
                reason: missReason,
                before,
                pc,
                requestedAddress: normalizedRequested,
                reachedTarget: false,
                target: targetSummary,
                hit,
                stopId: stop.stopId,
                stopReason: hit.reason,
              },
              action: 'run_to_breakpoint', changed: true, after: 'halted',
              stopId: stop.stopId, stopReason: hit.reason, pc, hit, target: targetSummary,
              reachedTarget: false,
              temporaryBreakpoints: tempState.active.size,
              startedFromRunning: reply.value?.alreadyRunning === true,
              source: 'real', simulated: false,
            });
          }
          return debugEnvelopeOk(takeoverEnvelope({
            action: 'run_to_breakpoint',
            operationId: textOf(ctx?.operationId),
            core: 0,
            before,
            after: 'halted',
            stopId: stop.stopId,
            stopReason: hit.reason,
            pc,
            hit,
            target: targetSummary,
            reachedTarget: true,
            temporaryBreakpoints: tempState.active.size,
            startedFromRunning: reply.value?.alreadyRunning === true,
            observedAt: now(),
          }));
        },
      });
    }

    // op === 'close'：必须已人工接管；沿用调试服务同一清理路径（人工暂停保持 manual_halt）。
    const required = requireTakeover();
    if (required !== null) return required;
    return idempotent({
      ...idempotency,
      action: DEBUG_TOOL_ACTIONS.debug_session,
      run: async () => actionClose(auditCtx, {
        action: 'close', devSessionId: record.session.sessionId, generation: record.generation, reason: 'human-takeover',
      }, scope),
    });
  }

  function parseControlTarget(params, scope, { action, verb } = {}) {
    const problem = controlProblemOf(params);
    if (problem !== null) return { failure: problem };
    const found = recordOf(params, scope);
    if (found.failure !== undefined) return { failure: found.failure };
    const record = found.record;
    if (sessions.has(record.session.sessionId) === false) return { failure: debugEnvelopeError('stale_session', '会话已关闭', { stage: 'validate', details: { reason: 'session-closed' } }) };
    const closing = closingProblem(record);
    if (closing !== null) return { failure: closing };
    if (!active) return { failure: disabledFailure() };
    if (params.runId !== undefined && params.runId !== record.runId) {
      return { failure: debugEnvelopeError('stale_session', 'runId 不匹配，旧运行现场已失效', { stage: 'validate', details: { reason: 'run-mismatch', expected: record.runId, received: params.runId } }) };
    }
    const core = debugControlValue(action, params, 'core');
    return { record, core };
  }

  async function actionReset(ctx, params, scope) {
    const pre = parseControlTarget(params, scope, { action: 'reset', verb: 'reset' });
    if (pre.failure !== undefined) return pre.failure;
    const record = pre.record;
    const resetType = textOf(debugControlValue('reset', params, 'resetType'));
    const expectedState = params.expectedState === undefined ? null : textOf(params.expectedState);
    // 写入、复位与调试控制共用目标校验：先核验当前调试会话记录归属（record 会话/通道/代次/run/stop 未变），
    // 再经同一 beforeHardware 活体目标授权（审计严格 true + TTL/撤权 + 实时绑定）才下发硬复位。
    const controlTargetProblem = registryIdentityProblem(record);
    if (controlTargetProblem !== null) {
      return debugEnvelopeError('stale_session', '调试复位前会话目标或通道代次已变化', {
        stage: 'validate', executed: false,
        details: { reason: controlTargetProblem },
      });
    }
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control, action: 'reset', deviceId: record.deviceId, impact: 'reset',
      sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
    });
    if (auth.failure !== undefined) return auth.failure;
    return idempotent({
      ctx, projectKey: scope.projectKey, targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`, requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control, params: { action: 'reset', ...params },
      run: async () => {
        const before = record.lastCores?.[0]?.state ?? 'unknown';
        const reply = await executeSessionCommand(record, {
          method: 'reset', params: { resetType }, operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null,
          timeoutMs: requestTimeoutMs * 2,
        });
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'reset', executed: true, reference: textOf(ctx?.operationId) });
        const value = reply.value ?? {};
        const after = value.state ?? 'unknown';
        // S3：reset 成功即创建新 runId；旧计划/旧运行控制凭据失效，历史快照仍保留旧 runId。
        let rotation;
        try {
          rotation = rotateRun(record, 'reset');
        } catch (error) {
          return debugEnvelopeError('state_unknown', `reset 后新运行身份创建失败：${error?.message ?? error}`, {
            stage: 'reset', executed: true, reference: textOf(ctx?.operationId),
            details: { reason: 'run-rotate-failed', resetType, before, after },
          });
        }
        const stop = nextStop('reset', 'host-reset', 0, { before, after, haltedByUs: false });
        recordStop(record, stop, { reason: 'reset', resetType, pc: value.pc ?? null, runId: record.runId });
        updateCore(record, 0, after, after === 'unknown' ? { reason: 'reset-state-unknown' } : {});
        if (value.pc !== undefined && value.pc !== null) record.lastPc = value.pc;
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          stopId: stop.stopId, core: 0, reason: 'reset', stage: 'complete', requestId: params.requestId,
          resetType, ...grantUsed(auth.grant, params.grantRef),
        });
        mark(record, 'debug.control.reset', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
        if (expectedState !== null && after !== expectedState) {
          return debugEnvelopeError('state_unknown', `reset 后状态 ${after} 与 expectedState ${expectedState} 不一致`, {
            stage: 'verify_reset', executed: true, reference: stop.stopId,
            details: { reason: 'expected-state-mismatch', resetType, before, after, expectedState },
            action: 'reset', resetType, before, after, expectedState, stopId: stop.stopId,
            runId: record.runId, previousRunId: rotation.previousRunId,
            stalePlans: rotation.stalePlans,
            rebind: { deviceId: record.deviceId, endpointId: record.endpointId, targets: value.targets ?? [], basis: 'targets table + curstate' },
            source: 'real', simulated: false,
          });
        }
        return debugEnvelopeOk({
          action: 'reset', operationId: textOf(ctx?.operationId), resetType, before, after, expectedState,
          pc: value.pc ?? null, stopId: stop.stopId,
          runId: record.runId,
          previousRunId: rotation.previousRunId,
          stalePlans: rotation.stalePlans,
          staleExperiments: rotation.cancelledExperiments,
          rebind: {
            deviceId: record.deviceId, endpointId: record.endpointId, targets: value.targets ?? [],
            cpu0Examined: true, basis: 'targets table + curstate',
          },
          crossCore: { cpu1: 'unknown', note: 'reset may affect both targets; CPU1 state is not claimed' },
          source: 'real', simulated: false,
        });
      },
    });
  }

  async function actionStep(ctx, params, scope) {
    const pre = parseControlTarget(params, scope, { action: 'step', verb: 'step' });
    if (pre.failure !== undefined) return pre.failure;
    const record = pre.record;
    const level = textOf(debugControlValue('step', params, 'level')) ?? 'instruction';
    if (params.stopId !== undefined && params.stopId !== record.stop?.stopId) {
      return debugEnvelopeError('stale_stop', 'stopId 不匹配', { stage: 'validate', details: { reason: 'stop-mismatch', expected: record.stop?.stopId ?? null } });
    }
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control, action: 'step', deviceId: record.deviceId, impact: 'step',
      sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
    });
    if (auth.failure !== undefined) return auth.failure;
    return idempotent({
      ctx, projectKey: scope.projectKey, targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`, requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control, params: { action: 'step', ...params },
      run: async () => {
        const reply = await executeSessionCommand(record, {
          method: 'step', operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs,
        });
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'step', executed: true, reference: textOf(ctx?.operationId) });
        const value = reply.value ?? {};
        const stop = nextStop('step', 'host-step', 0, { before: 'halted', after: 'halted', haltedByUs: false });
        recordStop(record, stop, { reason: 'step', pc: value.afterPc ?? null });
        updateCore(record, 0, 'halted');
        if (value.afterPc !== undefined) record.lastPc = value.afterPc;
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          stopId: stop.stopId, core: 0, reason: 'step', stage: 'complete', requestId: params.requestId,
          ...grantUsed(auth.grant, params.grantRef),
        });
        mark(record, 'debug.control.step', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
        return debugEnvelopeOk({
          action: 'step', operationId: textOf(ctx?.operationId), level: 'instruction',
          beforePc: value.beforePc ?? null, afterPc: value.afterPc ?? null, changed: value.changed === true,
          after: 'halted', stopId: stop.stopId, source: 'real', simulated: false,
        });
      },
    });
  }

  function breakpointAddressProblem(address, length) {
    if (typeof address !== 'string' || !/^0x[0-9a-fA-F]+$/.test(address)) return 'address must be hex (0x...)';
    if (![2, 4].includes(length)) return 'breakpoint length must be 2 or 4';
    const value = Number.parseInt(address.slice(2), 16);
    // Xtensa 的 PC 可以是奇数地址（真实 step 实测 0x403c8ab9）；断点地址是否可用由
    // OpenOCD/hardware 决定，Host 不先按 2/4 字节强行拒绝。内存/观察点仍严格对齐。
    return Number.isSafeInteger(value) ? null : 'address is out of range';
  }

  async function actionBreakpointSet(ctx, params, scope) {
    const pre = parseControlTarget(params, scope, { action: 'breakpoint_set', verb: 'breakpoint_set' });
    if (pre.failure !== undefined) return pre.failure;
    const record = pre.record;
    const address = textOf(params.address);
    const length = debugControlValue('breakpoint_set', params, 'length');
    const problem = breakpointAddressProblem(address, length);
    if (problem !== null) return debugEnvelopeError('invalid_argument', `断点地址无效：${problem}`, { stage: 'validate', details: { reason: 'breakpoint-address-invalid', problem } });
    const type = textOf(debugControlValue('breakpoint_set', params, 'type')) ?? 'hw';
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control, action: 'breakpoint', deviceId: record.deviceId, impact: 'breakpoint',
      sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
    });
    if (auth.failure !== undefined) return auth.failure;
    return idempotent({
      ctx, projectKey: scope.projectKey, targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`, requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control, params: { action: 'breakpoint_set', ...params },
      run: async () => {
        if (record.breakpoints.size >= DEBUG_LIMITS.maxBreakpointsOwned) {
          return debugEnvelopeError('busy', '自有断点数量达到上限', { stage: 'preflight', details: { reason: 'owned-limit', limit: DEBUG_LIMITS.maxBreakpointsOwned } });
        }
        if ([...record.breakpoints.values()].some((item) => item.address === address.toLowerCase())) {
          return debugEnvelopeError('busy', `断点 ${address} 已存在`, { stage: 'preflight', details: { reason: 'breakpoint-exists', address } });
        }
        const reply = await executeSessionCommand(record, {
          method: 'breakpoint-set', params: { address: address.toLowerCase(), length, type: 'hw' },
          operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs,
        });
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'breakpoint', executed: true });
        const handle = `bp-${++record.breakpointSeq}`;
        const owner = identityOf(ctx);
        record.breakpoints.set(handle, {
          handle, kind: 'breakpoint', address: address.toLowerCase(), length, type: 'hw', owner, createdAt: now(),
        });
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          core: 0, reason: 'breakpoint-set', stage: 'complete', requestId: params.requestId,
          ...grantUsed(auth.grant, params.grantRef),
        });
        mark(record, 'debug.control.breakpoint_set', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
        return debugEnvelopeOk({
          action: 'breakpoint_set', handle, address: address.toLowerCase(), length, type: 'hw', owner,
          slots: { used: record.breakpoints.size, total: 'unknown', observedAccepted: 6 },
          listed: reply.value?.listed ?? null, source: 'real', simulated: false,
        });
      },
    });
  }

  async function actionBreakpointRemove(ctx, params, scope) {
    const pre = parseControlTarget(params, scope, { action: 'breakpoint_remove', verb: 'breakpoint_remove' });
    if (pre.failure !== undefined) return pre.failure;
    const record = pre.record;
    const handle = textOf(params.handle);
    const owned = record.breakpoints.get(handle) ?? null;
    if (owned === null) return debugEnvelopeError('invalid_argument', `没有自有断点句柄 ${handle}`, { stage: 'validate', details: { reason: 'handle-not-found', handle } });
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control, action: 'breakpoint', deviceId: record.deviceId, impact: 'breakpoint',
      sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
    });
    if (auth.failure !== undefined) return auth.failure;
    return idempotent({
      ctx, projectKey: scope.projectKey, targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`, requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control, params: { action: 'breakpoint_remove', ...params },
      run: async () => {
        const reply = await executeSessionCommand(record, {
          method: 'breakpoint-remove', params: { address: owned.address },
          operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs,
        });
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'breakpoint', executed: true });
        if (reply.value?.stillListed === true) {
          return debugEnvelopeError('state_unknown', `断点 ${owned.address} 移除后仍在 OpenOCD 列表中`, {
            stage: 'verify_remove', executed: true, details: { reason: 'breakpoint-still-listed', handle, address: owned.address },
          });
        }
        record.breakpoints.delete(handle);
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          core: 0, reason: 'breakpoint-remove', stage: 'complete', requestId: params.requestId,
          ...grantUsed(auth.grant, params.grantRef),
        });
        mark(record, 'debug.control.breakpoint_remove', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
        return debugEnvelopeOk({
          action: 'breakpoint_remove', handle, address: owned.address, removed: true,
          slots: { used: record.breakpoints.size, total: 'unknown', observedAccepted: 6 },
          source: 'real', simulated: false,
        });
      },
    });
  }

  async function actionWatchpointSet(ctx, params, scope) {
    const pre = parseControlTarget(params, scope, { action: 'watchpoint_set', verb: 'watchpoint_set' });
    if (pre.failure !== undefined) return pre.failure;
    const record = pre.record;
    const address = textOf(params.address);
    const length = debugControlValue('watchpoint_set', params, 'length');
    let access = textOf(debugControlValue('watchpoint_set', params, 'access')) ?? 'w';
    if (access === 'rw') access = 'a';
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control, action: 'watchpoint', deviceId: record.deviceId, impact: 'watchpoint',
      sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
    });
    if (auth.failure !== undefined) return auth.failure;
    return idempotent({
      ctx, projectKey: scope.projectKey, targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`, requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control, params: { action: 'watchpoint_set', ...params },
      run: async () => {
        if (record.watchpoints.size >= DEBUG_LIMITS.maxWatchpointsOwned) {
          return debugEnvelopeError('busy', '自有观察点数量达到上限', { stage: 'preflight', details: { reason: 'owned-limit', limit: DEBUG_LIMITS.maxWatchpointsOwned } });
        }
        if ([...record.watchpoints.values()].some((item) => item.address === address.toLowerCase())) {
          return debugEnvelopeError('busy', `观察点 ${address} 已存在`, { stage: 'preflight', details: { reason: 'watchpoint-exists', address } });
        }
        const reply = await executeSessionCommand(record, {
          method: 'watchpoint-set', params: { address: address.toLowerCase(), length, access },
          operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs,
        });
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'watchpoint', executed: true });
        const handle = `wp-${++record.watchpointSeq}`;
        const owner = identityOf(ctx);
        record.watchpoints.set(handle, {
          handle, kind: 'watchpoint', address: address.toLowerCase(), length, access, owner, createdAt: now(),
        });
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          core: 0, reason: 'watchpoint-set', stage: 'complete', requestId: params.requestId,
          ...grantUsed(auth.grant, params.grantRef),
        });
        mark(record, 'debug.control.watchpoint_set', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
        return debugEnvelopeOk({
          action: 'watchpoint_set', handle, address: address.toLowerCase(), length, access, owner,
          slots: { used: record.watchpoints.size, total: 'unknown', observedAccepted: 2 },
          listed: reply.value?.listed ?? null, source: 'real', simulated: false,
        });
      },
    });
  }

  async function actionWatchpointRemove(ctx, params, scope) {
    const pre = parseControlTarget(params, scope, { action: 'watchpoint_remove', verb: 'watchpoint_remove' });
    if (pre.failure !== undefined) return pre.failure;
    const record = pre.record;
    const handle = textOf(params.handle);
    const owned = record.watchpoints.get(handle) ?? null;
    if (owned === null) return debugEnvelopeError('invalid_argument', `没有自有观察点句柄 ${handle}`, { stage: 'validate', details: { reason: 'handle-not-found', handle } });
    const auth = await requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_control, action: 'watchpoint', deviceId: record.deviceId, impact: 'watchpoint',
      sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
    });
    if (auth.failure !== undefined) return auth.failure;
    return idempotent({
      ctx, projectKey: scope.projectKey, targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`, requestId: params.requestId,
      action: DEBUG_TOOL_ACTIONS.debug_control, params: { action: 'watchpoint_remove', ...params },
      run: async () => {
        const reply = await executeSessionCommand(record, {
          method: 'watchpoint-remove', params: { address: owned.address },
          operationId: textOf(ctx?.operationId), signal: ctx?.signal ?? null, timeoutMs: requestTimeoutMs,
        });
        if (reply?.ok !== true) return mapFailure(reply, { stage: 'watchpoint', executed: true });
        if (reply.value?.stillListed === true) {
          return debugEnvelopeError('state_unknown', `观察点 ${owned.address} 移除后仍在 OpenOCD 列表中`, {
            stage: 'verify_remove', executed: true, details: { reason: 'watchpoint-still-listed', handle, address: owned.address },
          });
        }
        record.watchpoints.delete(handle);
        recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_control, 'succeeded', null, {
          sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
          core: 0, reason: 'watchpoint-remove', stage: 'complete', requestId: params.requestId,
          ...grantUsed(auth.grant, params.grantRef),
        });
        mark(record, 'debug.control.watchpoint_remove', 'succeeded', textOf(ctx?.operationId), null, identityOf(ctx));
        return debugEnvelopeOk({
          action: 'watchpoint_remove', handle, address: owned.address, removed: true,
          slots: { used: record.watchpoints.size, total: 'unknown', observedAccepted: 2 },
          source: 'real', simulated: false,
        });
      },
    });
  }

  async function actionControlPlan(ctx, params, scope) {
    const problem = controlProblemOf(params);
    if (problem !== null) return problem;
    let record = null;
    if (params.devSessionId !== undefined) {
      const found = recordOf(params, scope);
      if (found.failure !== undefined) return found.failure;
      record = found.record;
      const profileFailure = targetProfileFailureOfRecord(record);
      if (profileFailure !== null) return profileFailure;
    }
    const actionName = debugControlValue('plan', params, 'actionName');
    let includePlan = null;
    if (params.include !== undefined) {
      if (actionName !== 'capture') {
        return debugEnvelopeError('invalid_argument', 'include 只适用于 capture 计划', {
          stage: 'validate', details: { reason: 'include-not-applicable', actionName },
        });
      }
      const normalized = normalizeInclude(params, record);
      if (normalized.failure !== undefined) return normalized.failure;
      includePlan = normalized.plan;
    }
    const warning = await preflightOnlineWindow(ctx, scope, actionName, DEBUG_CONTROL_ESTIMATED_DURATION_MS[actionName] ?? 0);
    return debugEnvelopeOk({
      action: 'plan',
      planId: `ctrl-plan-${now()}`,
      executable: false,
      note: 'plan 只计算影响/能力/权限，不触碰硬件；计划号不能替代授权',
      ...(warning === null ? {} : { warning, warnings: [warning] }),
      actionName,
      session: record === null ? null : { sessionId: record.session.sessionId, generation: record.generation, runId: record.runId },
      include: includePlan,
      impact: {
        changesExecution: actionName === 'capture' ? 'halt-then-resume-if-running' : actionName,
        writesMemory: false,
        writesFlash: false,
        affectsOtherCore: false,
        pauseBudgetMs: DEBUG_LIMITS.pauseBudgetDefaultMs,
      },
      required: {
        authorization: 'host project-scoped automatic authorization',
        capabilities: ['cpu0 examined', 'target state readable'],
      },
      capabilities: capabilityTable({ measured: record !== null, record }),
    });
  }

  /* ───────────────────────── debug_trace ───────────────────────── */

  function traceRingAppend(trace, event) {
    trace.produced += 1;
    trace.nextSeq += 1;
    assignTraceEventSeq(event, trace.nextSeq);
    trace.events.push(event);
    while (trace.events.length > trace.maxEvents) {
      trace.events.shift();
      trace.overwritten += 1;
    }
  }

  function traceStatusValue(trace) {
    const from = trace.events.length > 0 ? trace.events[0].seq : trace.nextSeq + 1;
    const to = trace.events.length > 0 ? trace.events[trace.events.length - 1].seq : trace.nextSeq;
    const elapsedMs = Math.max(1, (trace.stoppedAt ?? now()) - trace.startedAt);
    const clock = trace.clock ?? 'host-observed';
    return {
      traceId: trace.traceId,
      state: trace.state,
      cleaning: trace.cleaning === true,
      source: trace.source,
      streamRef: trace.streamRef,
      sessionId: trace.sessionId,
      generation: trace.generation,
      runId: trace.runId,
      clock,
      precision: clock === 'host-monotonic'
        ? 'millisecond host monotonic time; not device time'
        : 'millisecond host wall arrival time; not device time',
      actualInterval: 'push-events',
      dataRatePerSecond: Math.round((trace.produced / elapsedMs) * 1000 * 1000) / 1000,
      maxEvents: trace.maxEvents,
      produced: trace.produced,
      retained: trace.events.length,
      retainedRange: { from, to },
      // S5：exclusive-after 语义下，nextCursor 是最后已交付 seq；空读保持消费位置。
      nextCursor: trace.nextSeq,
      cursorSemantics: 'exclusive-after: next read uses after=nextCursor; nextCursor is last delivered seq (0 before first)',
      lost: {
        bufferOverwrite: trace.overwritten,
        sourceLost: traceSourceLostStateOf(trace),
        filtered: trace.filtered,
        pausedSampling: 0,
      },
      cleanup: trace.cleanup ?? { ok: true, unsubscribeError: null },
      filter: trace.filter,
      stopReason: trace.stopReason,
      stoppedAt: trace.stoppedAt,
      startedAt: trace.startedAt,
      durationMs: trace.durationMs,
    };
  }

  async function actionTrace(ctx, params, scope) {
    const action = params.action;
    const problem = fiveToolProblemOf('debug_trace', params);
    if (problem !== null) return problem;
    if (action === 'start') {
      const found = recordOf(params, scope);
      if (found.failure !== undefined) return found.failure;
      const record = found.record;
      if (!sessions.has(record.session.sessionId)) return debugEnvelopeError('stale_session', '会话已关闭', { stage: 'validate', details: { reason: 'session-closed' } });
      const traceClosing = closingProblem(record);
      if (traceClosing !== null) return traceClosing;
      if (!active) return disabledFailure();
      const auth = await requireGrant(ctx, params, scope, {
        auditAction: DEBUG_TOOL_ACTIONS.debug_trace, action: 'trace', deviceId: record.deviceId, impact: 'trace',
        sessionId: record.session.sessionId, runId: record.runId, requestId: params.requestId, record,
      });
      if (auth.failure !== undefined) return auth.failure;
      return idempotent({
        ctx,
        projectKey: scope.projectKey,
        targetKey: `device:${record.deviceId}:session:${record.session.sessionId}:gen:${record.generation}`,
        requestId: params.requestId,
        action: DEBUG_TOOL_ACTIONS.debug_trace,
        params: { action: 'start', ...params },
        run: () => startTraceNow(ctx, params, scope, record, auth),
      });
    }
    const traceId = textOf(params.traceId);
    if (traceId === null) return debugEnvelopeError('invalid_argument', `${action} 需要 traceId`, { stage: 'validate', details: { reason: 'trace-id-required' } });
    const trace = traces.get(traceId) ?? null;
    if (trace === null) return debugEnvelopeError('expired', `没有 trace ${traceId}`, { stage: 'validate', details: { reason: 'trace-not-found' } });
    if (trace.projectKey !== scope.projectKey) return debugEnvelopeError('permission_denied', 'trace 不属于当前项目', { stage: 'authorize', details: { reason: 'trace-project-mismatch' } });
    if (action === 'status') return debugEnvelopeOk({ action: 'status', ...traceStatusValue(trace) });
    if (action === 'stop') {
      const alreadyStopped = trace.state !== 'running';
      stopTrace(trace, 'caller');
      recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_trace, 'succeeded', null, {
        sessionId: trace.sessionId, runId: trace.runId, reason: 'trace-stop', stage: 'stop',
      });
      return debugEnvelopeOk({ action: 'stop', alreadyStopped, ...traceStatusValue(trace) });
    }
    if (action === 'read') {
      const after = Number.isInteger(params.after) ? params.after : 0;
      if (after < 0) return debugEnvelopeError('invalid_argument', 'after 必须是非负整数', { stage: 'validate', details: { reason: 'cursor-invalid' } });
      const limit = Number.isInteger(params.limit) ? params.limit : 128;
      if (limit < 1 || limit > DEBUG_LIMITS.maxTraceRead) return debugEnvelopeError('invalid_argument', `limit 必须是 1–${DEBUG_LIMITS.maxTraceRead}`, { stage: 'validate', details: { reason: 'limit-invalid' } });
      const from = trace.events.length > 0 ? trace.events[0].seq : trace.nextSeq + 1;
      const to = trace.events.length > 0 ? trace.events[trace.events.length - 1].seq : trace.nextSeq;
      const events = trace.events.filter((event) => event.seq > after).slice(0, limit);
      const gaps = after < from - 1
        ? [{ from: after + 1, to: from - 1, reason: 'buffer-overwrite' }]
        : [];
      return debugEnvelopeOk({
        action: 'read',
        traceId,
        state: trace.state,
        cleaning: trace.cleaning === true,
        clock: trace.clock ?? 'host-observed',
        events: events.map((event) => ({ ...event })),
        // S5：exclusive-after。nextCursor 是最后已交付 seq；没有新事件时保持调用方原有位置，
        // 后续第一个新事件（seq=after+1）不会被跳过。
        nextCursor: events.length > 0 ? events[events.length - 1].seq : after,
        cursorSemantics: 'exclusive-after: pass nextCursor as after; repeated same after returns same page (caller dedupe by seq)',
        retainedRange: { from, to },
        gaps,
        cleanup: trace.cleanup ?? { ok: true, unsubscribeError: null },
        lost: { bufferOverwrite: trace.overwritten, sourceLost: traceSourceLostStateOf(trace), filtered: trace.filtered },
      });
    }
    return debugEnvelopeError('invalid_argument', `未知 trace 动作 ${String(action)}`, { stage: 'validate', details: { reason: 'action-unsupported' } });
  }

  async function startTraceNow(ctx, params, scope, record, auth) {
    const recordProfile = targetProfileOfRecord(record);
    if (recordProfile === null) return targetProfileFailureOfRecord(record);
    const source = textOf(params.source) ?? 'serial_event';
    if (source !== 'serial_event') {
      return debugEnvelopeError('unsupported', `trace 来源 ${source} 不可用`, {
        stage: 'preflight',
        executed: false,
        details: { reason: 'trace-source-unavailable', source, supported: ['serial_event'], capabilities: traceSourceTable(recordProfile) },
      });
    }
    if (params.intervalMs !== undefined) {
      return debugEnvelopeError('unsupported', 'serial_event 是推事件源，不支持采样间隔', {
        stage: 'preflight', executed: false, details: { reason: 'sampling-not-supported', source },
      });
    }
    if (serial === null || typeof serial.listSessions !== 'function' || typeof serial.subscribe !== 'function') {
      return debugEnvelopeError('unsupported', '串口事件源未装配', { stage: 'preflight', executed: false, details: { reason: 'serial-source-unavailable' } });
    }
    const streamRef = textOf(params.streamRef);
    if (streamRef === null) return debugEnvelopeError('invalid_argument', 'trace.start 需要 streamRef', { stage: 'validate', details: { reason: 'stream-ref-required' } });
    const sessionsList = serial.listSessions({ scope }) ?? [];
    const serialSession = sessionsList.find((entry) => entry.id === streamRef) ?? null;
    if (serialSession === null) {
      return debugEnvelopeError('disconnected', `串口流 ${streamRef} 不在当前项目`, { stage: 'preflight', executed: false, details: { reason: 'stream-not-found', streamRef } });
    }
    const sourceKey = `${scope.projectKey}\u0000${streamRef}`;
    if (sourceTraces.has(sourceKey)) {
      return debugEnvelopeError('busy', '该串口流已有活动 trace；一个来源只允许一个生产者', {
        stage: 'preflight', executed: false, retryable: true,
        details: { reason: 'source-busy', traceId: sourceTraces.get(sourceKey) },
      });
    }
    // S10：单会话活动 trace 数量上限（maxTracesPerSession=2）。
    const activeForSession = [...traces.values()]
      .filter((entry) => entry.sessionId === record.session.sessionId && entry.state === 'running').length;
    if (activeForSession >= DEBUG_LIMITS.maxTracesPerSession) {
      return debugEnvelopeError('busy', `单会话最多允许 ${DEBUG_LIMITS.maxTracesPerSession} 个活动 trace`, {
        stage: 'preflight', executed: false, retryable: true,
        details: {
          reason: 'trace-limit',
          limit: DEBUG_LIMITS.maxTracesPerSession,
          active: activeForSession,
          running: [...traces.values()].filter((entry) => entry.sessionId === record.session.sessionId && entry.state === 'running').map((entry) => entry.traceId),
        },
      });
    }
    const maxEvents = Number.isInteger(params.maxEvents) ? params.maxEvents : 256;
    if (maxEvents < 4 || maxEvents > DEBUG_LIMITS.maxTraceEvents) {
      return debugEnvelopeError('invalid_argument', `maxEvents 必须是 4–${DEBUG_LIMITS.maxTraceEvents}`, { stage: 'validate', details: { reason: 'trace-capacity' } });
    }
    const durationMs = Number.isInteger(params.durationMs) ? params.durationMs : DEBUG_LIMITS.traceDurationDefaultMs;
    if (durationMs < 1_000 || durationMs > DEBUG_LIMITS.traceDurationMaxMs) {
      return debugEnvelopeError('invalid_argument', `durationMs 必须是 1000–${DEBUG_LIMITS.traceDurationMaxMs}`, { stage: 'validate', details: { reason: 'trace-duration' } });
    }
    const filter = isPlainObject(params.filter) && typeof params.filter.contains === 'string'
      ? { contains: params.filter.contains.slice(0, 128) }
      : null;
    const trace = {
      traceId: `trace-${++traceSequence}`,
      state: 'running',
      cleaning: false,
      clock: 'host-observed',
      source: 'serial_event',
      sourceKey,
      streamRef,
      sessionId: record.session.sessionId,
      generation: record.generation,
      runId: record.runId,
      projectKey: scope.projectKey,
      startedAt: now(),
      stoppedAt: null,
      stopReason: null,
      durationMs,
      maxEvents,
      filter,
      events: [],
      nextSeq: 0,
      produced: 0,
      overwritten: 0,
      filtered: 0,
      sourceLost: false,
      unsubscribeError: null,
      cleanup: { ok: true, unsubscribeError: null },
      timer: null,
      unsubscribe: null,
    };
    traces.set(trace.traceId, trace);
    sourceTraces.set(sourceKey, trace.traceId);
    try {
      const serialStream = typeof serial.serialStreamDescriptor === 'function'
        ? serial.serialStreamDescriptor({ streamRef, scope })
        : null;
      const source = createSerialEventSource({
        serial,
        scope,
        streamRef,
        generation: serialStream?.generation ?? null,
        channelId: serialStream?.channelId ?? null,
        onEvent: (line) => {
          if (trace.state !== 'running') return;
          const text = typeof line?.text === 'string' ? line.text : String(line?.text ?? '');
          if (trace.filter !== null && !text.includes(trace.filter.contains)) {
            trace.filtered += 1;
            return;
          }
          const event = serialTraceEventOf(line, {
            streamRef,
            generation: record.generation,
            runId: record.runId,
            evidenceRef: trace.traceId,
            now,
          });
          trace.clock = event.clock;
          traceRingAppend(trace, event);
          if (trace.produced % 32 === 0) {
            pruneHistory();
            if (trace.state !== 'running') return;
          }
        },
        onSourceLost: () => {
          trace.sourceLost = true;
          stopTrace(trace, 'source-lost');
        },
      });
      trace.unsubscribe = () => source.close();
    } catch (error) {
      sourceTraces.delete(sourceKey);
      traces.delete(trace.traceId);
      return debugEnvelopeError('disconnected', `订阅串口流失败：${error?.message ?? error}`, { stage: 'subscribe', executed: false, details: { reason: 'subscribe-failed', streamRef } });
    }
    trace.timer = setTimeout(() => stopTrace(trace, 'duration'), durationMs);
    if (typeof trace.timer?.unref === 'function') trace.timer.unref();
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_trace, 'succeeded', null, {
      sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
      reason: 'trace-start', stage: 'start', requestId: params.requestId,
      ...grantUsed(auth.grant, params.grantRef),
    });
    mark(record, 'debug.trace.start', 'running', textOf(ctx?.operationId), {
      traceId: trace.traceId, streamRef, source: 'serial_event',
    });
    return debugEnvelopeOk({ action: 'start', ...traceStatusValue(trace) });
  }

  /* ───────────────────────── debug_experiment ───────────────────────── */

  function planValue(plan) {
    return {
      planId: plan.planId,
      state: plan.state,
      fingerprint: plan.fingerprint,
      createdAt: plan.createdAt,
      expiresAt: plan.expiresAt,
      sessionId: plan.sessionId,
      generation: plan.generation,
      runId: plan.runId,
      normalized: plan.normalized,
      expectedInterventions: plan.expectedInterventions,
      triggerSource: plan.normalized.trigger.source,
      missingConditions: plan.missingConditions,
      grant: plan.grant,
    };
  }

  function planExpired(plan) {
    return now() > plan.expiresAt;
  }

  function experimentSamples(exp) {
    return intervalsFromEvents(
      exp.events.map((event) => ({
        hostTime: event.hostTime,
        hostMonotonic: Number.isFinite(event.hostMonotonic) ? event.hostMonotonic : undefined,
        seq: Number.isInteger(event.sourceSeq) ? event.sourceSeq : event.seq,
      })),
      { gapThresholdMs: exp.normalized.gapThresholdMs ?? null },
    );
  }

  function experimentProgress(exp) {
    const samples = experimentSamples(exp);
    const valid = samples.filter((sample) => sample.valid).length;
    const abnormal = samples.filter((sample) => sample.valid
      && (summaryAbnormalCheck(exp, sample))).length;
    return {
      triggered: exp.triggerCount,
      events: exp.events.length,
      validSamples: valid,
      invalidSamples: samples.filter((sample) => !sample.valid).length,
      passedSamples: Math.max(0, valid - abnormal),
      duplicates: exp.duplicates,
      filtered: exp.filtered,
      lateEvents: exp.lateEvents,
      lateDuplicates: exp.lateDuplicates ?? 0,
      missedTriggers: exp.missedTriggers,
      remainingBudgetMs: Math.max(0, exp.normalized.timeoutMs - (now() - exp.startedAt)),
    };
  }

  function summaryAbnormalCheck(exp, sample) {
    const compare = exp.normalized.compare;
    if (compare === null || compare === undefined) return false;
    switch (compare.op) {
      case 'gt': return sample.deltaMs > compare.threshold;
      case 'gte': return sample.deltaMs >= compare.threshold;
      case 'lt': return sample.deltaMs < compare.threshold;
      case 'lte': return sample.deltaMs <= compare.threshold;
      case 'eq': return sample.deltaMs === compare.threshold;
      default: return false;
    }
  }

  function experimentLateAudit(exp) {
    const windowMs = exp.lateAuditWindowMs ?? DEBUG_LIMITS.experimentLateAuditWindowMs;
    const openedAt = exp.endedAt ?? null;
    return {
      windowMs,
      openedAt,
      closesAt: openedAt === null ? null : openedAt + windowMs,
      received: exp.lateEvents,
      duplicates: exp.lateDuplicates ?? 0,
      afterWindow: exp.lateAfterWindow ?? 0,
      countedInResult: true,
      note: 'events after terminal are counted separately; samples/verdict/state stay frozen',
    };
  }

  function syncExperimentLateAudit(exp) {
    const result = exp.result;
    if (result === null || typeof result !== 'object') return;
    if (result.counts !== null && typeof result.counts === 'object') {
      result.counts.lateEvents = exp.lateEvents;
      result.counts.lateDuplicates = exp.lateDuplicates ?? 0;
      result.counts.duplicates = exp.duplicates;
    }
    result.lateAudit = experimentLateAudit(exp);
  }

  function experimentResultValue(exp, state, reason) {
    const summary = summarizeExperiment({
      events: exp.events.map((event) => ({
        hostTime: event.hostTime,
        hostMonotonic: Number.isFinite(event.hostMonotonic) ? event.hostMonotonic : undefined,
        seq: Number.isInteger(event.sourceSeq) ? event.sourceSeq : event.seq,
      })),
      compare: exp.normalized.compare,
      gapThresholdMs: exp.normalized.gapThresholdMs ?? null,
      onGap: exp.normalized.onGap,
      status: state,
    });
    const record = exp.record ?? null;
    const elf = record?.elf === null || record?.elf === undefined
      ? null
      : { ref: record.elf.ref, sha256: record.elf.sha256, match: record.elf.match };
    return {
      experimentId: exp.experimentId,
      planId: exp.planId,
      state,
      reason,
      planFingerprint: exp.fingerprint,
      sessionId: exp.sessionId,
      generation: exp.generation,
      runId: exp.runId,
      source: 'serial_event',
      clock: summary.clock,
      precision: summary.precision,
      window: {
        startedAt: exp.startedAt, endedAt: exp.endedAt, timeoutMs: exp.normalized.timeoutMs,
        startCursor: exp.startCursor, cursorAvailable: exp.startCursor !== null,
        cursorNote: exp.startCursor === null ? 'serial_event push source exposed no retained line cursor' : 'serial snapshot cursor',
      },
      counts: {
        triggered: exp.triggerCount,
        events: exp.events.length,
        valid: summary.validCount,
        invalid: summary.invalidCount,
        abnormal: summary.abnormalCount,
        passed: summary.passedCount,
        duplicates: exp.duplicates,
        filtered: exp.filtered,
        lateEvents: exp.lateEvents,
        lateDuplicates: exp.lateDuplicates ?? 0,
        missedTriggers: exp.missedTriggers,
      },
      passed: summary.passedCount,
      samples: summary.samples,
      stats: { minMs: summary.minMs, maxMs: summary.maxMs, meanMs: summary.meanMs },
      abnormal: summary.abnormal,
      invalid: summary.invalid,
      verdict: summary.verdict,
      pass: summary.pass,
      events: exp.events.map((event) => ({ ...event })),
      snapshots: exp.snapshots.map((item) => ({ ...item })),
      lateAudit: experimentLateAudit(exp),
      context: {
        runId: exp.runId,
        generation: exp.generation,
        firmware: record?.evidence ? {
          cpu0Examined: record.evidence.cpu0Examined,
          cpu1Examination: record.evidence.cpu1Examination,
          resetCause: record.evidence.resetCause ?? null,
        } : null,
        elf,
        clock: summary.clock,
        crossRunNote: 'cross-run comparison must account for firmware, configuration and clock differences; this result carries its own context',
      },
      samplesRetainedOnTimeout: state === 'timed_out' ? exp.events.length : undefined,
      cleaning: exp.cleaning === true,
      cleanup: exp.cleanup ?? { ok: true, unsubscribeError: null, retained: false },
      ...exp.cleanup !== undefined && exp.cleanup.ok !== true
        ? { cleanupError: exp.cleanup.unsubscribeError ?? 'unsubscribe-failed', cleanupPending: true }
        : {},
    };
  }

  /** 停止实验的监听与计时器；取消/超时/完成都走同一清理；释放失败不吞错。 */
  function stopExperimentSource(exp) {
    if (exp.timer !== null) {
      clearTimeout(exp.timer);
      exp.timer = null;
    }
    let error = null;
    if (typeof exp.unsubscribe === 'function') {
      try {
        const result = exp.unsubscribe();
        if (typeof result === 'string' && result.trim() !== '') error = result.trim();
        else if (result !== null && typeof result === 'object' && typeof result.message === 'string') error = result.message;
      } catch (caught) {
        error = typeof caught?.message === 'string' && caught.message !== '' ? caught.message : 'unsubscribe-failed';
      }
      exp.unsubscribe = null;
    }
    exp.sourceClosed = error === null;
    exp.unsubscribeError = error;
    exp.cleanup = { ok: error === null, unsubscribeError: error, retained: error !== null };
    return exp.cleanup;
  }

  function finalizeExperiment(exp, state, reason) {
    if (TERMINAL_EXPERIMENT_STATES.includes(exp.state)) return exp.result;
    exp.cleaning = true;
    const cleanup = stopExperimentSource(exp);
    exp.state = state;
    exp.reason = reason ?? null;
    exp.endedAt = now();
    exp.cleaning = cleanup.ok !== true;
    exp.plan.state = state;
    exp.plan.experimentState = state;
    const result = experimentResultValue(exp, state, reason);
    exp.result = result;
    const auditCtx = exp.auditCtx ?? {};
    const cleanupFailed = cleanup.ok !== true;
    recordAudit(auditCtx, DEBUG_TOOL_ACTIONS.debug_experiment,
      cleanupFailed ? 'failed' : (state === 'completed' ? 'succeeded' : 'failed'),
      cleanupFailed ? 'state_unknown' : (state === 'completed' ? null : (state === 'timed_out' ? 'timeout' : state === 'cancelled' ? 'cancelled' : 'state_unknown')), {
        sessionId: exp.sessionId, runId: exp.runId, deviceId: exp.deviceId,
        reason: cleanupFailed ? 'experiment-cleanup-failed' : `experiment-${state}`, stage: 'result',
        ...exp.grant === null ? {} : { grantId: exp.grant.id, grantResult: 'used' },
      });
    const record = exp.record ?? null;
    if (record !== null) {
      mark(record, 'debug.experiment', state, exp.operationId ?? null, {
        experimentId: exp.experimentId,
        planId: exp.planId,
        verdict: result?.verdict ?? null,
        pass: result?.pass ?? null,
        cleanupError: cleanup.unsubscribeError ?? null,
      }, exp.auditCtx?.identity ?? null);
    }
    return result;
  }

  function cancelExperiment(exp, reason = 'caller') {
    if (TERMINAL_EXPERIMENT_STATES.includes(exp.state)) {
      return { alreadyTerminal: true, result: exp.result };
    }
    return finalizeExperiment(exp, 'cancelled', reason);
  }

  function experimentEventKey(exp, line) {
    const text = typeof line?.text === 'string' ? line.text : String(line?.text ?? '');
    const sourceSeq = Number.isInteger(line?.seq) ? line.seq : null;
    const key = sourceSeq === null
      ? `${Number.isFinite(line?.hostTime) ? line.hostTime : now()}\u0000${text}`
      : `seq:${sourceSeq}`;
    return { key, text, sourceSeq };
  }

  function onExperimentEvent(exp, line) {
    const { key, text, sourceSeq } = experimentEventKey(exp, line);
    if (exp.state !== 'armed' && exp.state !== 'collecting') {
      // 迟到审计窗口：终态后的回调单独记账并同步到已发布结果，不增添样本、不改写判定。
      exp.lateEvents += 1;
      const closesAt = exp.endedAt === null ? null : exp.endedAt + (exp.lateAuditWindowMs ?? DEBUG_LIMITS.experimentLateAuditWindowMs);
      if (closesAt !== null && now() > closesAt) exp.lateAfterWindow = (exp.lateAfterWindow ?? 0) + 1;
      if (exp.eventKeys.has(key)) {
        exp.lateDuplicates = (exp.lateDuplicates ?? 0) + 1;
        exp.duplicates += 1;
      } else {
        exp.eventKeys.add(key);
      }
      syncExperimentLateAudit(exp);
      return;
    }
    if (!text.includes(exp.normalized.trigger.contains)) {
      exp.filtered += 1;
      return;
    }
    if (exp.eventKeys.has(key)) {
      exp.duplicates += 1;
      return;
    }
    exp.eventKeys.add(key);
    exp.triggerCount += 1;
    const hostMonotonic = Number.isFinite(line?.hostMonotonic) ? line.hostMonotonic : null;
    exp.events.push({
      seq: exp.events.length + 1,
      sourceSeq,
      source: 'serial_event',
      generation: exp.generation,
      runId: exp.runId,
      hostTime: Number.isFinite(line?.hostTime) ? line.hostTime : now(),
      hostMonotonic,
      clock: hostMonotonic !== null ? 'host-monotonic' : 'host-observed',
      deviceTime: null,
      text,
      evidenceRef: exp.experimentId,
    });
    if (exp.state === 'armed') exp.state = 'collecting';
    // S9：先判最终样本有效性与 onGap，再决终态；最后一条触发缺口时不得 completed + gap_failed 并存。
    const invalid = experimentSamples(exp).filter((sample) => !sample.valid);
    if (exp.normalized.onGap === 'fail' && invalid.length > 0) {
      finalizeExperiment(exp, 'failed', 'gap_failed');
      return;
    }
    if (exp.events.length >= exp.normalized.requiredEvents) {
      finalizeExperiment(exp, 'completed', 'required-events');
    }
  }

  async function actionExperimentPlan(ctx, params, scope) {
    const problem = fiveToolProblemOf('debug_experiment', { action: 'plan', ...params });
    if (problem !== null) return problem;
    const found = recordOf(params, scope);
    if (found.failure !== undefined) return found.failure;
    const record = found.record;
    if (sessions.has(record.session.sessionId) === false) return debugEnvelopeError('stale_session', '会话已关闭', { stage: 'validate', details: { reason: 'session-closed' } });
    const planClosing = closingProblem(record);
    if (planClosing !== null) return planClosing;
    if (!active) return disabledFailure();
    const trigger = isPlainObject(params.trigger) ? params.trigger : null;
    if (trigger === null || typeof trigger.source !== 'string' || typeof trigger.streamRef !== 'string') {
      return debugEnvelopeError('invalid_argument', 'trigger 需要 source/streamRef', { stage: 'validate', details: { reason: 'trigger-shape' } });
    }
    if (trigger.source !== 'serial_event') {
      return debugEnvelopeError('unsupported', `实验触发源 ${trigger.source} 不可用`, { stage: 'preflight', details: { reason: 'trigger-source-unavailable', supported: ['serial_event'] } });
    }
    if (typeof trigger.contains !== 'string' || trigger.contains === '' || trigger.contains.length > 128) {
      return debugEnvelopeError('invalid_argument', 'trigger.contains 必须是 1–128 字符', { stage: 'validate', details: { reason: 'trigger-contains' } });
    }
    const collect = Array.isArray(params.collect) ? params.collect : null;
    if (collect === null || collect.length === 0) {
      return debugEnvelopeError('invalid_argument', 'collect 必须是非空数组', { stage: 'validate', details: { reason: 'collect-required' } });
    }
    for (const item of collect) {
      if (!isPlainObject(item) || typeof item.kind !== 'string') {
        return debugEnvelopeError('invalid_argument', 'collect 项必须是带 kind 的对象', { stage: 'validate', details: { reason: 'collect-shape' } });
      }
      if (item.kind === 'event_interval_ms') continue;
      if (item.kind === 'capture' || item.kind === 'snapshot') {
        const check = authorizeHostAction(ctx, {
          action: 'capture', impacts: ['capture'], deviceId: record.deviceId,
        });
        const evaluation = check.ok === true
          ? { ok: true }
          : { ok: false, reason: check.reason };
        if (evaluation.ok !== true) {
          recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_experiment, 'blocked', 'permission_denied', {
            sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
            reason: evaluation.reason, stage: 'authorize',
            ...textOf(params.grantRef) === null ? {} : { grantId: textOf(params.grantRef) },
            grantResult: evaluation.reason,
          });
          return debugEnvelopeError('permission_denied', '实验夹带 capture/snapshot 未通过 Host 自动授权判定', {
            stage: 'authorize',
            executed: false,
            details: { reason: evaluation.reason, kind: item.kind },
          });
        }
        continue;
      }
      return debugEnvelopeError('unsupported', `不支持的采集项 ${item.kind}；不允许任意脚本或递归实验`, {
        stage: 'preflight', executed: false, details: { reason: 'collect-kind-unsupported', kind: item.kind },
      });
    }
    const compare = isPlainObject(params.compare) ? params.compare : null;
    if (compare === null || compare.metric !== 'event_interval_ms'
      || !['gt', 'gte', 'lt', 'lte', 'eq'].includes(compare.op)
      || !Number.isFinite(compare.threshold)) {
      return debugEnvelopeError('invalid_argument', 'compare 需要 metric:event_interval_ms、op 与数值 threshold', { stage: 'validate', details: { reason: 'compare-shape' } });
    }
    const repeat = Number.isInteger(params.repeat) ? params.repeat : 5;
    if (repeat < 1 || repeat > 100) return debugEnvelopeError('invalid_argument', 'repeat 必须是 1–100', { stage: 'validate', details: { reason: 'repeat-range' } });
    const timeoutMs = Number.isInteger(params.timeoutMs) ? params.timeoutMs : 30_000;
    if (timeoutMs < 1_000 || timeoutMs > 600_000) return debugEnvelopeError('invalid_argument', 'timeoutMs 必须是 1000–600000', { stage: 'validate', details: { reason: 'timeout-range' } });
    const onGap = params.onGap ?? 'invalidate';
    if (!['invalidate', 'fail'].includes(onGap)) return debugEnvelopeError('invalid_argument', 'onGap 必须是 invalidate / fail', { stage: 'validate', details: { reason: 'on-gap-invalid' } });
    const missingConditions = [];
    if (serial === null || typeof serial.listSessions !== 'function') {
      missingConditions.push('serial-event-source-unavailable');
    } else {
      const streams = serial.listSessions({ scope }) ?? [];
      if (!streams.some((entry) => entry.id === trigger.streamRef)) missingConditions.push('streamRef-not-found');
    }
    const gapThresholdMs = Number.isFinite(trigger.gapThresholdMs) ? trigger.gapThresholdMs : null;
    if (gapThresholdMs !== null && (gapThresholdMs < 1 || gapThresholdMs > 600_000)) {
      return debugEnvelopeError('invalid_argument', 'trigger.gapThresholdMs 必须是 1–600000', { stage: 'validate', details: { reason: 'gap-threshold-range' } });
    }
    const normalized = {
      sessionId: record.session.sessionId,
      generation: record.generation,
      runId: record.runId,
      trigger: { source: trigger.source, streamRef: trigger.streamRef, contains: trigger.contains, gapThresholdMs },
      collect: collect.map((item) => ({ ...item })),
      compare: { metric: 'event_interval_ms', op: compare.op, threshold: compare.threshold },
      repeat,
      requiredEvents: repeat + 1,
      timeoutMs,
      onGap,
      noRecursive: true,
      noArbitraryScript: true,
    };
    const fingerprint = createHash('sha256').update(canonicalJson(normalized)).digest('hex');
    const plan = {
      planId: `plan-${++planSequence}`,
      projectKey: scope.projectKey,
      sessionId: record.session.sessionId,
      generation: record.generation,
      runId: record.runId,
      normalized,
      fingerprint,
      state: 'planned',
      createdAt: now(),
      expiresAt: now() + DEBUG_LIMITS.planTtlMs,
      expectedInterventions: collect.some((item) => item.kind === 'capture') ? ['capture'] : [],
      missingConditions,
      ctx: { kind: identityOf(ctx).kind, actor: identityOf(ctx).actor },
    };
    plans.set(plan.planId, plan);
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_experiment, 'succeeded', null, {
      sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
      reason: 'experiment-plan', stage: 'plan',
    });
    return debugEnvelopeOk({ action: 'plan', ...planValue(plan) });
  }

  async function actionExperiment(ctx, params, scope) {
    const action = params.action;
    if (action === 'plan') return actionExperimentPlan(ctx, params, scope);
    const problem = fiveToolProblemOf('debug_experiment', params);
    if (problem !== null) return problem;
    if (action === 'start' && textOf(params.planId) === null) {
      return debugEnvelopeError('invalid_argument', 'start 需要 planId/experimentId', { stage: 'validate', details: { reason: 'plan-id-required' } });
    }
    const idParam = textOf(params.experimentId ?? params.planId);
    const existingExperiment = experiments.get(idParam)
      ?? [...experiments.values()].find((entry) => entry.planId === idParam) ?? null;
    const planId = existingExperiment?.planId ?? idParam;
    const plan = plans.get(planId) ?? null;
    if (plan === null) return debugEnvelopeError('expired', `没有计划 ${planId}`, { stage: 'validate', details: { reason: 'plan-not-found' } });
    if (plan.projectKey !== scope.projectKey) return debugEnvelopeError('permission_denied', '计划不属于当前项目', { stage: 'authorize', details: { reason: 'plan-project-mismatch' } });

    if (action === 'start') {
      if (planExpired(plan)) {
        plan.state = 'expired';
        return debugEnvelopeError('expired', '计划已过期，请重新 plan', { stage: 'validate', executed: false, reference: planId, details: { reason: 'plan-expired', expiresAt: plan.expiresAt } });
      }
      const startRequestId = textOf(params.requestId);
      if (startRequestId === null) {
        return debugEnvelopeError('invalid_argument', 'experiment.start 需要 requestId', {
          stage: 'validate', details: { reason: 'request-id-required', action: 'experiment.start' },
        });
      }
      const planDevice = recordDeviceOf(plan);
      const planLiveRecord = sessions.get(plan.normalized.sessionId) ?? null;
      const auth = await requireGrant(ctx, params, scope, {
        auditAction: DEBUG_TOOL_ACTIONS.debug_experiment, action: 'experiment', deviceId: planDevice, impact: 'experiment',
        sessionId: plan.sessionId, runId: plan.runId, requestId: startRequestId,
        ...(planLiveRecord === null ? {} : { record: planLiveRecord }),
      });
      if (auth.failure !== undefined) return auth.failure;
      return idempotent({
        ctx,
        projectKey: scope.projectKey,
        targetKey: `device:${planDevice}:session:${plan.normalized.sessionId}:gen:${plan.normalized.generation}`,
        requestId: startRequestId,
        action: DEBUG_TOOL_ACTIONS.debug_experiment,
        params: { action: 'start', ...params },
        run: () => experimentStartNow(ctx, params, scope, plan, planId, auth),
      });
    }

    if (action === 'cancel') {
      if (existingExperiment !== null) {
        const alreadyTerminal = ['completed', 'timed_out', 'cancelled', 'failed'].includes(existingExperiment.state);
        const result = alreadyTerminal ? existingExperiment.result : cancelExperiment(existingExperiment, 'caller');
        return debugEnvelopeOk({
          action: 'cancel', planId, experimentId: existingExperiment.experimentId,
          state: result?.state ?? existingExperiment.state,
          terminal: existingExperiment.cleaning !== true,
          cleaning: existingExperiment.cleaning === true,
          cleanup: existingExperiment.cleanup ?? { ok: true, unsubscribeError: null, retained: false },
          ...existingExperiment.unsubscribeError === null || existingExperiment.unsubscribeError === undefined
            ? {}
            : { cleanupError: existingExperiment.unsubscribeError },
          alreadyCancelled: existingExperiment.state === 'cancelled', noNextRound: true,
          result: result ?? null,
        });
      }
      const already = plan.state === 'cancelled';
      plan.state = 'cancelled';
      plan.cancelledAt = now();
      return debugEnvelopeOk({ action: 'cancel', planId, state: 'cancelled', terminal: true, cleaning: false, alreadyCancelled: already, noNextRound: true });
    }
    if (action === 'status') {
      if (existingExperiment !== null) {
        return debugEnvelopeOk({
          action: 'status', planId, experimentId: existingExperiment.experimentId,
          state: existingExperiment.state, cleaning: existingExperiment.cleaning === true,
          cleanup: existingExperiment.cleanup ?? { ok: true, unsubscribeError: null, retained: false },
          ...existingExperiment.unsubscribeError === null || existingExperiment.unsubscribeError === undefined
            ? {}
            : { cleanupError: existingExperiment.unsubscribeError },
          lateAudit: experimentLateAudit(existingExperiment),
          fingerprint: existingExperiment.fingerprint, planFingerprint: existingExperiment.fingerprint,
          sessionId: existingExperiment.sessionId, generation: existingExperiment.generation, runId: existingExperiment.runId,
          progress: experimentProgress(existingExperiment),
          result: isTerminalExperiment(existingExperiment) ? existingExperiment.result : null,
        });
      }
      return debugEnvelopeOk({
        action: 'status', ...planValue(plan),
        progress: { triggered: 0, events: 0, validSamples: 0, invalidSamples: 0, remainingBudgetMs: plan.normalized.timeoutMs },
        cleaning: false,
      });
    }
    if (action === 'result') {
      if (existingExperiment === null) {
        return debugEnvelopeError('unsupported', '实验尚未运行，不能给出结果', {
          stage: 'preflight', executed: false, reference: planId,
          details: { reason: 'experiment-not-run', noSamples: true },
        });
      }
      if (!['completed', 'timed_out', 'cancelled', 'failed'].includes(existingExperiment.state)) {
        return debugEnvelopeError('busy', '实验仍在运行，结果尚未确定', {
          stage: 'operation', executed: false, retryable: true, reference: existingExperiment.experimentId,
          details: { reason: 'experiment-running', state: existingExperiment.state },
        });
      }
      return debugEnvelopeOk({ action: 'result', planId, result: existingExperiment.result });
    }

  }

  async function experimentStartNow(ctx, params, scope, plan, planId, auth) {
    if (planExpired(plan)) {
      plan.state = 'expired';
      return debugEnvelopeError('expired', '计划已过期，请重新 plan', { stage: 'validate', executed: false, reference: planId, details: { reason: 'plan-expired', expiresAt: plan.expiresAt } });
    }
    if (!active) return disabledFailure();
    if (!sessions.has(plan.normalized.sessionId)) {
      return debugEnvelopeError('stale_session', '计划绑定的会话已关闭', { stage: 'validate', executed: false, details: { reason: 'session-closed' } });
    }
    if (plan.normalized.sessionId !== textOf(params.devSessionId) || plan.normalized.generation !== params.generation) {
      return debugEnvelopeError('stale_session', '计划绑定的会话/代次与本次 start 不一致', { stage: 'validate', executed: false, details: { reason: 'plan-binding-mismatch' } });
    }
    const planRecord = sessions.get(plan.normalized.sessionId) ?? null;
    if (planRecord === null) {
      return debugEnvelopeError('stale_session', '计划绑定的会话不可用', { stage: 'validate', executed: false, details: { reason: 'session-closed' } });
    }
    const experimentClosing = closingProblem(planRecord);
    if (experimentClosing !== null) return experimentClosing;
    // S3：执行前复核 plan.runId 与当前运行；reset/固件变化后的旧计划直接 stale。
    if (plan.normalized.runId !== planRecord.runId || plan.state === 'stale') {
      return debugEnvelopeError('stale_session', '计划绑定的运行已失效（reset/新运行），请重新 plan', {
        stage: 'validate', executed: false, reference: planId,
        details: {
          reason: 'run-mismatch', expected: planRecord.runId, planRunId: plan.normalized.runId,
          planState: plan.state, staleReason: plan.staleReason ?? null,
        },
      });
    }
    if (plan.state !== 'planned' || plan.experimentId !== undefined) {
      return debugEnvelopeError('busy', '计划已经启动或终止；每次运行使用新计划', { stage: 'preflight', executed: false, details: { reason: 'plan-consumed', state: plan.state } });
    }
    if (plan.expectedInterventions.includes('capture')) {
      return debugEnvelopeError('unsupported', '实验的 capture 采集尚未实现；事件间隔采集可用', {
        stage: 'preflight', executed: false, reference: planId,
        details: { reason: 'capture-collect-not-implemented', collect: plan.normalized.collect },
      });
    }
    const planDevice = recordDeviceOf(plan);
    if (serial === null || typeof serial.listSessions !== 'function' || typeof serial.subscribe !== 'function') {
      return debugEnvelopeError('unsupported', 'serial_event 来源未装配', { stage: 'preflight', executed: false, details: { reason: 'experiment-source-unavailable' } });
    }
    const streams = serial.listSessions({ scope }) ?? [];
    if (!streams.some((entry) => entry.id === plan.normalized.trigger.streamRef)) {
      return debugEnvelopeError('disconnected', `串口流 ${plan.normalized.trigger.streamRef} 不在当前项目`, {
        stage: 'preflight', executed: false, details: { reason: 'stream-not-found', streamRef: plan.normalized.trigger.streamRef },
      });
    }
    const record = sessions.get(plan.normalized.sessionId) ?? null;
    const experiment = {
      experimentId: `experiment-${++experimentSequence}`,
      planId: plan.planId,
      projectKey: scope.projectKey,
      sessionId: plan.normalized.sessionId,
      generation: plan.normalized.generation,
      runId: plan.normalized.runId,
      deviceId: planDevice,
      normalized: plan.normalized,
      fingerprint: plan.fingerprint,
      state: 'arming',
      reason: null,
      startedAt: now(),
      endedAt: null,
      startCursor: null,
      events: [],
      eventKeys: new Set(),
      triggerCount: 0,
      filtered: 0,
      duplicates: 0,
      lateEvents: 0,
      lateDuplicates: 0,
      lateAfterWindow: 0,
      lateAuditWindowMs: DEBUG_LIMITS.experimentLateAuditWindowMs,
      lateWindow: null,
      missedTriggers: 0,
      sourceLost: false,
      unsubscribeError: null,
      cleanup: { ok: true, unsubscribeError: null, retained: false },
      snapshots: [],
      timer: null,
      unsubscribe: null,
      cleaning: false,
      result: null,
      plan,
      record,
      grant: auth.grant,
      auditCtx: { scope, identity: identityOf(ctx), client: ctx?.client ?? null, operationId: textOf(ctx?.operationId) },
      operationId: textOf(ctx?.operationId),
    };
    try {
      const serialStream = typeof serial.serialStreamDescriptor === 'function'
        ? serial.serialStreamDescriptor({ streamRef: plan.normalized.trigger.streamRef, scope })
        : null;
      const source = createSerialEventSource({
        serial,
        scope,
        streamRef: plan.normalized.trigger.streamRef,
        generation: serialStream?.generation ?? null,
        channelId: serialStream?.channelId ?? null,
        onSnapshot: (frame) => {
          let cursor = 0;
          for (const line of Array.isArray(frame?.lines) ? frame.lines : []) {
            if (Number.isInteger(line?.seq)) cursor = Math.max(cursor, line.seq);
          }
          experiment.startCursor = cursor === 0 ? null : cursor;
        },
        onEvent: (line) => onExperimentEvent(experiment, line),
        onSourceLost: () => {
          experiment.sourceLost = true;
          finalizeExperiment(experiment, 'failed', 'source-lost');
        },
      });
      experiment.unsubscribe = () => source.close();
    } catch (error) {
      return debugEnvelopeError('disconnected', `实验订阅串口流失败：${error?.message ?? error}`, {
        stage: 'subscribe', executed: false, details: { reason: 'subscribe-failed', streamRef: plan.normalized.trigger.streamRef },
      });
    }
    experiments.set(experiment.experimentId, experiment);
    plan.experimentId = experiment.experimentId;
    plan.state = 'armed';
    experiment.state = 'armed';
    experiment.timer = setTimeout(() => finalizeExperiment(experiment, 'timed_out', 'timeout'), plan.normalized.timeoutMs);
    if (typeof experiment.timer?.unref === 'function') experiment.timer.unref();
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_experiment, 'succeeded', null, {
      sessionId: plan.normalized.sessionId, runId: plan.normalized.runId, deviceId: planDevice,
      reason: 'experiment-start', stage: 'start', requestId: textOf(params.requestId),
      ...grantUsed(auth.grant, params.grantRef),
    });
    if (record !== null) mark(record, 'debug.experiment', 'armed', textOf(ctx?.operationId));
    return debugEnvelopeOk({
      action: 'start', experimentId: experiment.experimentId, planId: plan.planId,
      state: experiment.state, fingerprint: plan.fingerprint, planFingerprint: plan.fingerprint,
      startCursor: experiment.startCursor,
      cursorAvailable: experiment.startCursor !== null,
      requiredEvents: plan.normalized.requiredEvents,
      timeoutMs: plan.normalized.timeoutMs,
      source: 'serial_event',
      clock: 'host-observed',
      precision: 'millisecond host arrival time; device time not provided',
      evidenceRef: experiment.experimentId,
      cleaning: false,
    });
  }

  function recordDeviceOf(plan) {
    const record = sessions.get(plan.sessionId) ?? closedSessions.get(plan.sessionId) ?? null;
    return record?.deviceId ?? null;
  }

  function extractMacFromIdentity(value) {
    const raw = textOf(value);
    if (raw === null) return null;
    if (MAC_PATTERN.test(raw)) return raw.toUpperCase();
    const prefixed = /^(?:esp32s3|usb-jtag):([0-9a-f]{2}(?::[0-9a-f]{2}){5})$/i.exec(raw);
    if (prefixed !== null) return prefixed[1].toUpperCase();
    const usb = parseUsbInstanceId(raw);
    if (usb !== null && MAC_PATTERN.test(usb.suffix)) return usb.suffix.toUpperCase();
    return null;
  }

  function addNormalizedConflictKey(keys, prefix, value) {
    const text = textOf(value);
    if (text === null) return;
    keys.add(`${prefix.toLowerCase()}:${text.toUpperCase()}`);
  }

  function addPhysicalConflictKeys(keys, value) {
    const raw = textOf(value);
    if (raw === null) return;
    const colon = raw.indexOf(':');
    if (colon > 0) {
      const prefix = raw.slice(0, colon).toLowerCase();
      const rest = raw.slice(colon + 1);
      if (['path', 'id', 'device', 'mac', 'proberef', 'probeserial', 'probelocator', 'portgroup'].includes(prefix)) {
        addNormalizedConflictKey(keys, prefix, rest);
        const mac = extractMacFromIdentity(rest);
        if (mac !== null) addNormalizedConflictKey(keys, 'mac', mac);
        return;
      }
      if (prefix === 'usb-serial') {
        const port = canonicalPortPath(rest);
        if (port !== null) addNormalizedConflictKey(keys, 'path', port);
      }
    }
    const mac = extractMacFromIdentity(raw);
    if (mac !== null) addNormalizedConflictKey(keys, 'mac', mac);
  }

  function takeoverPhysicalKeysOfRecord(record) {
    const keys = new Set();
    if (typeof record.deviceId === 'string' && record.deviceId.trim() !== '') {
      addNormalizedConflictKey(keys, 'device', record.deviceId);
      addPhysicalConflictKeys(keys, record.deviceId);
    }
    const canonicalRef = canonicalProbeRefOf(record.probeRef);
    if (canonicalRef !== null) {
      addNormalizedConflictKey(keys, 'proberef', canonicalRef);
      addPhysicalConflictKeys(keys, canonicalRef);
    }
    if (typeof record.probeSerial === 'string' && record.probeSerial.trim() !== '') {
      addNormalizedConflictKey(keys, 'probeserial', record.probeSerial);
      addPhysicalConflictKeys(keys, record.probeSerial);
    }
    const canonicalLocator = canonicalPortPath(record.probeLocator);
    if (canonicalLocator !== null) {
      addNormalizedConflictKey(keys, 'probelocator', canonicalLocator);
      if (/^COM\d+$|^\/DEV\//i.test(canonicalLocator)) addNormalizedConflictKey(keys, 'path', canonicalLocator);
    }
    for (const key of Array.isArray(record.physicalPortKeys) ? record.physicalPortKeys : []) {
      addPhysicalConflictKeys(keys, key);
    }
    if (typeof record.deviceClaim?.stableIdentity === 'string' && record.deviceClaim.stableIdentity.trim() !== '') {
      for (const key of physicalPortResourceKeys({ stableId: record.deviceClaim.stableIdentity })) {
        addPhysicalConflictKeys(keys, key);
      }
    }
    const reservation = reservationOfRecord(record);
    if (reservation !== null) {
      for (const key of reservation.keys ?? []) addPhysicalConflictKeys(keys, key);
      for (const key of reservation.physicalLock?.keys ?? []) addPhysicalConflictKeys(keys, key);
    }
    return keys;
  }

  function takeoverSessionKeysOfRecord(record) {
    const keys = new Set();
    for (const id of [
      record.session?.sessionId,
      record.devSessionId,
      record.workspaceDevSessionId,
      record.targetWorkspaceId,
    ]) {
      const text = textOf(id);
      if (text !== null) keys.add(text);
    }
    return keys;
  }

  function takeoverKeysOfTarget(target = {}) {
    const physical = new Set();
    const sessionIds = new Set();
    const raw = isPlainObject(target) ? target : {};
    for (const id of [raw.deviceId, raw.targetDeviceId, raw.deviceRef]) {
      const text = textOf(id);
      if (text !== null) {
        addNormalizedConflictKey(physical, 'device', text);
        addPhysicalConflictKeys(physical, text);
      }
    }
    const canonicalRef = canonicalProbeRefOf(raw.probeRef);
    if (canonicalRef !== null) {
      addNormalizedConflictKey(physical, 'proberef', canonicalRef);
      addPhysicalConflictKeys(physical, canonicalRef);
    }
    for (const serialVal of [raw.probeSerial, raw.serial, raw.serialNumber, raw.mac]) {
      const text = textOf(serialVal);
      if (text !== null) {
        addNormalizedConflictKey(physical, 'probeserial', text);
        addPhysicalConflictKeys(physical, text);
      }
    }
    for (const loc of [raw.probeLocator, raw.locator]) {
      const canonical = canonicalPortPath(loc);
      if (canonical !== null) {
        addNormalizedConflictKey(physical, 'probelocator', canonical);
        if (/^COM\d+$|^\/DEV\//i.test(canonical)) addNormalizedConflictKey(physical, 'path', canonical);
      }
    }
    if (typeof raw.portGroup === 'string' && raw.portGroup.trim() !== '') {
      addNormalizedConflictKey(physical, 'portgroup', raw.portGroup);
    }
    for (const key of physicalPortResourceKeys({
      path: textOf(raw.path) ?? textOf(raw.portPath),
      stableId: textOf(raw.stableId),
      strongStableId: textOf(raw.pnpId) ?? textOf(raw.stableId),
      effectiveStableId: textOf(raw.serialNumber) ?? textOf(raw.mac),
      catalogIdentity: isPlainObject(raw.catalogIdentity) ? raw.catalogIdentity : null,
    })) {
      addPhysicalConflictKeys(physical, key);
    }
    for (const pnp of [raw.pnpId, raw.parentPnpId, raw.serialInterfaceId, raw.jtagInterfaceId]) {
      const text = textOf(pnp);
      if (text !== null) {
        addNormalizedConflictKey(physical, 'id', text);
        addPhysicalConflictKeys(physical, text);
      }
    }
    for (const key of Array.isArray(raw.physicalKeys) ? raw.physicalKeys : []) {
      addPhysicalConflictKeys(physical, key);
    }
    for (const id of [raw.sessionId, raw.devSessionId, raw.workspaceDevSessionId]) {
      const text = textOf(id);
      if (text !== null) sessionIds.add(text);
    }
    return { physical, sessionIds };
  }

  function takeoverConflictDetailsForRecord(record, requesterProjectKey = null) {
    const takeover = activeTakeoverOf(record);
    const crossProject = requesterProjectKey !== null && requesterProjectKey !== record.projectKey;
    if (crossProject) {
      return Object.freeze({
        reason: 'session-taken-over',
        conflictScope: 'device',
        crossProject: true,
        takeover: Object.freeze({ active: true, actor: 'human' }),
      });
    }
    return Object.freeze({
      reason: 'session-taken-over',
      conflictScope: 'device',
      projectKey: record.projectKey,
      deviceId: record.deviceId,
      sessionId: record.session.sessionId,
      generation: record.generation,
      ...(typeof takeover?.handoffId === 'string' && takeover.handoffId !== ''
        ? { handoffId: takeover.handoffId }
        : {}),
      takeover: takeoverObservationOf(record),
    });
  }

  /**
   * PR-1b：设备级接管冲突面查询（内部版，附 record 供审计）。
   * 同项目（或 global）按工作区/会话 + 物理设备键匹配；跨项目仅按物理设备键匹配并脱敏。
   */
  function findTakeoverConflictInternal(target = {}) {
    const raw = isPlainObject(target) ? target : {};
    const requesterProjectKey = textOf(raw.projectKey)
      ?? (raw.scope?.level === 'project' ? textOf(raw.scope.projectKey) : null);
    const { physical, sessionIds } = takeoverKeysOfTarget(raw);
    if (physical.size === 0 && sessionIds.size === 0) return null;

    for (const record of sessions.values()) {
      if (record.session?.state !== 'open') continue;
      const takeover = activeTakeoverOf(record);
      if (takeover === null) continue;
      const sameProject = requesterProjectKey === null || requesterProjectKey === record.projectKey;

      let matched = false;
      if (sameProject && sessionIds.size > 0) {
        const recordSessions = takeoverSessionKeysOfRecord(record);
        for (const id of sessionIds) {
          if (recordSessions.has(id)) {
            matched = true;
            break;
          }
        }
      }
      if (!matched && physical.size > 0) {
        const recordPhysical = takeoverPhysicalKeysOfRecord(record);
        for (const key of physical) {
          if (recordPhysical.has(key)) {
            matched = true;
            break;
          }
        }
      }
      if (!matched) continue;

      const crossProject = requesterProjectKey !== null && requesterProjectKey !== record.projectKey;
      const details = takeoverConflictDetailsForRecord(record, requesterProjectKey);
      return {
        active: true,
        crossProject,
        record,
        ...(crossProject ? {} : {
          projectKey: record.projectKey,
          deviceId: record.deviceId,
          sessionId: record.session.sessionId,
          generation: record.generation,
          handoffId: typeof takeover.handoffId === 'string' && takeover.handoffId !== ''
            ? takeover.handoffId
            : null,
        }),
        details,
      };
    }
    return null;
  }

  /** 是否存在任意处于活跃人工接管状态的 open 调试会话（O(n) 快速短路）。 */
  function hasActiveTakeover() {
    for (const record of sessions.values()) {
      if (record.session?.state === 'open' && activeTakeoverOf(record) !== null) return true;
    }
    return false;
  }

  /** 对外只读冲突面查询（不暴露内部 record 句柄）。 */
  function findTakeoverConflict(target = {}) {
    const found = findTakeoverConflictInternal(target);
    if (found === null) return null;
    const { record: _ignored, ...publicView } = found;
    return Object.freeze(publicView);
  }

  function debugOpenTakeoverRejection(ctx, scope, target) {
    const found = findTakeoverConflictInternal({
      ...target,
      scope,
      projectKey: scope?.projectKey ?? null,
    });
    if (found === null) return null;
    recordAudit(ctx, DEBUG_TOOL_ACTIONS.debug_session, 'blocked', 'busy', {
      sessionId: found.crossProject ? null : found.record.session.sessionId,
      runId: found.crossProject ? null : found.record.runId,
      deviceId: found.crossProject ? textOf(target?.deviceId) : found.record.deviceId,
      reason: 'session-taken-over',
      stage: 'authorize',
      requestId: textOf(target?.requestId),
    });
    return debugEnvelopeError('busy', '物理设备正处于人工调试接管状态，拒绝新开调试会话', {
      stage: 'authorize',
      executed: false,
      retryable: false,
      ...(found.crossProject ? {} : { reference: found.record.session.sessionId }),
      details: found.details,
      next: 'wait for the human operator to return control',
    });
  }

  /**
   * PR-B：人工接管期间拒绝 Agent 的控制类调试请求（只读查询继续）。
   * 目标会话由参数/计划/实验/追踪身份解析；接管与 sessionId+generation 绑定。
   */
  function takeoverTargetRecord(scope, toolName, source) {
    let id = textOf(source?.devSessionId);
    if (id === null && toolName === 'debug_experiment') {
      const experiment = textOf(source.experimentId) === null ? null : experiments.get(textOf(source.experimentId));
      const plan = textOf(source.planId) === null ? null : plans.get(textOf(source.planId));
      id = experiment?.sessionId ?? plan?.normalized?.sessionId ?? null;
    }
    if (id === null && toolName === 'debug_trace') {
      const trace = textOf(source.traceId) === null ? null : traces.get(textOf(source.traceId));
      id = trace?.sessionId ?? null;
    }
    if (id === null) return null;
    const record = sessions.get(id)
      ?? [...sessions.values()].find((candidate) => candidate.workspaceDevSessionId === id || candidate.devSessionId === id)
      ?? null;
    if (record === null || record.projectKey !== scope.projectKey) return null;
    return record;
  }

  function agentTakeoverRejection(ctx, toolName, verb, source, scope) {
    const mutating = (toolName === 'debug_control' && verb !== 'plan')
      || (toolName === 'debug_trace' && (verb === 'start' || verb === 'stop'))
      || (toolName === 'debug_experiment' && (verb === 'start' || verb === 'cancel'))
      || (toolName === 'debug_session' && verb === 'close');
    if (!mutating) return null;
    const record = takeoverTargetRecord(scope, toolName, source);
    if (record === null) return null;
    const takeover = activeTakeoverOf(record);
    if (takeover === null) return null;
    recordAudit(ctx, DEBUG_TOOL_ACTIONS[toolName], 'blocked', 'busy', {
      sessionId: record.session.sessionId, runId: record.runId, deviceId: record.deviceId,
      reason: 'session-taken-over', stage: 'authorize', requestId: textOf(source?.requestId),
    });
    return debugEnvelopeError('busy', '调试会话已由人工接管，Agent 控制请求已拒绝', {
      stage: 'authorize', executed: false, retryable: false,
      details: takeoverConflictDetailsForRecord(record, scope.projectKey),
      next: 'wait for the human operator to return control',
    });
  }

  async function command({ ctx, action, params } = {}) {
    const source = isPlainObject(params) ? params : {};
    const toolEntry = Object.entries(DEBUG_TOOL_ACTIONS).find(([, value]) => value === action) ?? null;
    if (toolEntry === null) {
      return debugEnvelopeError('invalid_argument', `未知调试动作 ${String(action)}`, { stage: 'validate', details: { reason: 'action-unknown' } });
    }
    const [toolName] = toolEntry;
    const verb = textOf(source.action);
    if (verb === null || !DEBUG_ACTIONS[toolName].includes(verb)) {
      return debugEnvelopeError('invalid_argument', `${toolName} 的动作必须是 ${DEBUG_ACTIONS[toolName].join(' / ')} 之一`, {
        stage: 'validate',
        details: { reason: 'tool-action-invalid', action: source.action ?? null },
      });
    }
    const scoped = scopeOf(ctx, source);
    if (scoped.failure !== undefined) {
      recordAudit(ctx, action, 'blocked', scoped.failure.error.code, { reason: 'scope-mismatch', stage: 'authorize' });
      return scoped.failure;
    }
    pruneHistory();
    const takeoverRejection = agentTakeoverRejection(ctx, toolName, verb, source, scoped.scope);
    if (takeoverRejection !== null) return takeoverRejection;
    try {
      switch (toolName) {
        case 'debug_session':
          if (verb === 'probes') return await actionProbes(ctx, source, scoped.scope);
          if (verb === 'open') return await actionOpen(ctx, source, scoped.scope);
          if (verb === 'launch') return await actionLaunch(ctx, source, scoped.scope);
          if (verb === 'attach') return await actionAttach(ctx, source, scoped.scope);
          if (verb === 'state') return await actionState(ctx, source, scoped.scope);
          if (verb === 'capabilities') return await actionCapabilities(ctx, source, scoped.scope);
          return await actionClose(ctx, source, scoped.scope);
        case 'debug_inspect':
          return await actionInspectRead(ctx, source, scoped.scope);
        case 'debug_control':
          if (verb === 'plan') return await actionControlPlan(ctx, source, scoped.scope);
          if (verb === 'capture') return await actionCapture(ctx, source, scoped.scope);
          if (verb === 'halt') return await actionHalt(ctx, source, scoped.scope);
          if (verb === 'resume') return await actionResume(ctx, source, scoped.scope);
          if (verb === 'reset') return await actionReset(ctx, source, scoped.scope);
          if (verb === 'step') return await actionStep(ctx, source, scoped.scope);
          if (verb === 'breakpoint_set') return await actionBreakpointSet(ctx, source, scoped.scope);
          if (verb === 'breakpoint_remove') return await actionBreakpointRemove(ctx, source, scoped.scope);
          if (verb === 'watchpoint_set') return await actionWatchpointSet(ctx, source, scoped.scope);
          if (verb === 'watchpoint_remove') return await actionWatchpointRemove(ctx, source, scoped.scope);
          return debugEnvelopeError('unsupported', `未知控制动作 ${verb}`, { stage: 'validate', details: { reason: 'action-unsupported' } });
        case 'debug_trace':
          return await actionTrace(ctx, source, scoped.scope);
        default:
          return await actionExperiment(ctx, source, scoped.scope);
      }
    } catch (error) {
      recordAudit(ctx, action, 'failed', 'state_unknown', { reason: 'unhandled', stage: 'operation' });
      return debugEnvelopeError('state_unknown', `调试服务内部异常：${error?.message ?? error}`, {
        stage: 'operation',
        executed: true,
        details: { reason: 'unhandled', cause: error instanceof Error ? error.name : 'unknown' },
      });
    }
  }

  /* ───────────── 窗口只读现场摘要（v1.3 B1/N1；只读已有快照，不碰目标） ───────────── */

  /** 快照在查询时刻的状态：与 `feedbackFor`/`debug_inspect.read` 同一 TTL 口径。 */
  function snapshotStatusOf(snapshotId, queryNow) {
    if (snapshotId === null) {
      return { snapshot: null, snapshotState: 'none', expired: false, expiredReason: null, snapshotExpiresAt: null };
    }
    const snapshot = snapshots.get(snapshotId) ?? null;
    if (snapshot === null) {
      return { snapshot: null, snapshotState: 'evicted', expired: true, expiredReason: 'snapshot-not-found', snapshotExpiresAt: null };
    }
    if (queryNow > snapshot.expiresAt) {
      return { snapshot, snapshotState: 'expired', expired: true, expiredReason: 'snapshot-expired', snapshotExpiresAt: snapshot.expiresAt };
    }
    return { snapshot, snapshotState: 'available', expired: false, expiredReason: null, snapshotExpiresAt: snapshot.expiresAt };
  }

  /** 每个会话的 ELF 符号按地址排序一次：窗口摘要只做只读查找，不重新解析 ELF。 */
  function symbolIndexFor(record) {
    const elf = record?.elf;
    if (elf === null || elf === undefined || !(elf.symbols instanceof Map)) return null;
    if (!Array.isArray(elf.sortedSymbols)) {
      elf.sortedSymbols = [...elf.symbols.values()]
        .filter((symbol) => Number.isInteger(symbol?.address) && symbol.address > 0
          && symbol.type !== 'SECTION' && symbol.type !== 'FILE')
        .sort((left, right) => left.address - right.address);
    }
    return elf.sortedSymbols;
  }

  /** PC → 最近的 ELF 符号 + 偏移；没有行表/DWARF 时只给符号，不冒充源码位置。 */
  function nearestSymbolOf(record, pc) {
    const index = symbolIndexFor(record);
    if (index === null) return { status: 'elf-not-retained', symbol: null };
    if (index.length === 0) return { status: 'no-symbol', symbol: null };
    let low = 0;
    let high = index.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (index[mid].address <= pc) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (found < 0) return { status: 'no-symbol', symbol: null };
    const symbol = index[found];
    const offset = pc - symbol.address;
    return {
      status: 'ok',
      symbol: {
        name: excerptTextOf(symbol.name),
        address: hex32Of(symbol.address),
        offset,
        size: Number.isInteger(symbol.size) ? symbol.size : null,
        type: excerptTextOf(symbol.type),
        // size=0 的符号仍按最近符号展示；是否严格包含 PC 由 containsPc 单独说明。
        containsPc: symbol.size > 0 ? offset < symbol.size : null,
      },
    };
  }

  /** 把 capture.memory 的值/字节块切成有界小切片。 */
  function blockBytesOf(block, maxBytes) {
    if (Array.isArray(block?.bytes)) return block.bytes.slice(0, maxBytes).filter((byte) => typeof byte === 'string');
    if (!Array.isArray(block?.values)) return [];
    const bytes = [];
    for (const word of block.values) {
      const value = Number.parseInt(String(word).slice(2), 16);
      if (!Number.isFinite(value)) break;
      bytes.push(`0x${(value & 0xff).toString(16).padStart(2, '0')}`);
      bytes.push(`0x${((value >>> 8) & 0xff).toString(16).padStart(2, '0')}`);
      bytes.push(`0x${((value >>> 16) & 0xff).toString(16).padStart(2, '0')}`);
      bytes.push(`0x${((value >>> 24) & 0xff).toString(16).padStart(2, '0')}`);
      if (bytes.length >= maxBytes) break;
    }
    return bytes.slice(0, maxBytes);
  }

  function experimentSampleOf(sample, experimentId) {
    if (!isPlainObject(sample)) return null;
    return {
      ref: Number.isInteger(sample.index) ? `experiment:${experimentId}#sample:${sample.index}` : null,
      index: Number.isInteger(sample.index) ? sample.index : null,
      fromSeq: Number.isInteger(sample.fromSeq) ? sample.fromSeq : null,
      toSeq: Number.isInteger(sample.toSeq) ? sample.toSeq : null,
      deltaMs: Number.isFinite(sample.deltaMs) ? sample.deltaMs : null,
      clock: excerptTextOf(sample.clock),
      ...excerptTextOf(sample.invalidReason) === null ? {} : { invalidReason: excerptTextOf(sample.invalidReason) },
    };
  }

  /**
   * 实验复验摘要：条件、判定、计数与异常样本引用。
   * 只读 `experiments` 里的已有结果；实验已被 TTL/条数淘汰时如实标 evicted。
   */
  function excerptOfExperiment(record, experimentId) {
    const id = textOf(experimentId);
    if (id === null) return null;
    const experiment = experiments.get(id) ?? null;
    if (experiment === null) {
      return freezeDeep({ available: false, experimentId: id, state: 'evicted', reason: 'experiment-not-found' });
    }
    if (experiment.projectKey !== record.projectKey
      || experiment.deviceId !== record.deviceId
      || experiment.sessionId !== record.session.sessionId
      || experiment.generation !== record.generation) {
      return freezeDeep({ available: false, experimentId: id, state: 'mismatch', reason: 'scope-mismatch' });
    }
    const result = isPlainObject(experiment.result) ? experiment.result : null;
    const normalized = isPlainObject(experiment.normalized) ? experiment.normalized : {};
    const trigger = isPlainObject(normalized.trigger) ? normalized.trigger : {};
    const compare = isPlainObject(normalized.compare) ? normalized.compare : {};
    const counts = isPlainObject(result?.counts) ? result.counts : {};
    const abnormal = Array.isArray(result?.abnormal) ? result.abnormal : [];
    const invalid = Array.isArray(result?.invalid) ? result.invalid : [];
    const pickCount = (key) => (Number.isFinite(counts[key]) ? counts[key] : null);
    const summary = {
      available: true,
      experimentId: id,
      planId: excerptTextOf(experiment.planId),
      state: excerptTextOf(experiment.state) ?? 'unknown',
      reason: excerptTextOf(experiment.reason),
      startedAt: Number.isFinite(experiment.startedAt) ? experiment.startedAt : null,
      endedAt: Number.isFinite(experiment.endedAt) ? experiment.endedAt : null,
      conditions: {
        trigger: {
          source: excerptTextOf(trigger.source),
          streamRef: excerptTextOf(trigger.streamRef),
          contains: excerptTextOf(trigger.contains),
          gapThresholdMs: Number.isFinite(trigger.gapThresholdMs) ? trigger.gapThresholdMs : null,
        },
        compare: {
          metric: excerptTextOf(compare.metric),
          op: excerptTextOf(compare.op),
          threshold: Number.isFinite(compare.threshold) ? compare.threshold : null,
        },
        repeat: Number.isInteger(normalized.repeat) ? normalized.repeat : null,
        requiredEvents: Number.isInteger(normalized.requiredEvents) ? normalized.requiredEvents : null,
        timeoutMs: Number.isInteger(normalized.timeoutMs) ? normalized.timeoutMs : null,
        onGap: excerptTextOf(normalized.onGap),
      },
      verdict: result === null ? null : excerptTextOf(result.verdict),
      pass: typeof result?.pass === 'boolean' ? result.pass : null,
      counts: {
        triggered: pickCount('triggered'),
        events: pickCount('events'),
        valid: pickCount('valid'),
        invalid: pickCount('invalid'),
        abnormal: pickCount('abnormal'),
        passed: pickCount('passed'),
        duplicates: pickCount('duplicates'),
        filtered: pickCount('filtered'),
        missedTriggers: pickCount('missedTriggers'),
      },
      stats: {
        minMs: Number.isFinite(result?.stats?.minMs) ? result.stats.minMs : null,
        maxMs: Number.isFinite(result?.stats?.maxMs) ? result.stats.maxMs : null,
        meanMs: Number.isFinite(result?.stats?.meanMs) ? result.stats.meanMs : null,
      },
      abnormal: {
        count: abnormal.length,
        samples: abnormal.slice(0, SNAPSHOT_EXCERPT_LIMITS.abnormalSamples)
          .map((sample) => experimentSampleOf(sample, id)).filter((sample) => sample !== null),
      },
      invalid: {
        count: invalid.length,
        samples: invalid.slice(0, SNAPSHOT_EXCERPT_LIMITS.invalidSamples)
          .map((sample) => experimentSampleOf(sample, id)).filter((sample) => sample !== null),
      },
      lateAudit: isPlainObject(result?.lateAudit) ? {
        received: Number.isFinite(result.lateAudit.received) ? result.lateAudit.received : null,
        duplicates: Number.isFinite(result.lateAudit.duplicates) ? result.lateAudit.duplicates : null,
      } : null,
    };
    summary.sizeBytes = jsonBytesOf(summary);
    return freezeDeep(summary);
  }

  /**
   * 快照正文的有界只读摘要（B1 的核心）。
   *
   * 全部来自 `takeSnapshot()` 已经保存的 `variables/tasks/capture.registers/capture.memory/
   * capture.stack`；这里不发起 capture、不补读、不暂停/恢复、不新建会话。作用域不匹配
   * （项目/设备/会话/代次）直接返回 mismatch；过期/淘汰分别返回 expired/evicted。
   */
  function excerptOfSnapshot(record, snapshotId, queryNow) {
    const status = snapshotStatusOf(snapshotId, queryNow);
    if (status.snapshot === null) {
      return freezeDeep({
        available: false,
        snapshotId,
        state: status.snapshotState,
        reason: status.expiredReason,
      });
    }
    const snapshot = status.snapshot;
    if (snapshot.projectKey !== record.projectKey
      || snapshot.hardware?.deviceId !== record.deviceId
      || snapshot.sessionId !== record.session.sessionId
      || snapshot.generation !== record.generation) {
      return freezeDeep({ available: false, snapshotId, state: 'mismatch', reason: 'scope-mismatch' });
    }
    if (status.expired) {
      return freezeDeep({
        available: false,
        snapshotId,
        state: 'expired',
        reason: status.expiredReason,
        expiresAt: snapshot.expiresAt,
      });
    }
    const captured = isPlainObject(snapshot.capture) ? snapshot.capture : {};
    const registers = isPlainObject(captured.registers) ? captured.registers : {};
    const registerNames = Object.keys(registers).filter((name) => typeof registers[name] === 'string');
    const registerItems = registerNames.slice(0, SNAPSHOT_EXCERPT_LIMITS.registers)
      .map((name) => ({ name, value: registers[name] }));
    const missingAll = Array.isArray(captured.missing) ? captured.missing : [];
    const missing = missingAll.slice(0, SNAPSHOT_EXCERPT_LIMITS.missing).map((item) => ({
      kind: excerptTextOf(item?.kind),
      name: excerptTextOf(item?.name),
      reason: excerptTextOf(item?.reason),
    }));
    const pcValue = typeof registers.pc === 'string' ? registers.pc : null;
    const pc = pcValue === null ? null : hexNumber(pcValue);
    const nearest = pc === null ? { status: 'no-pc', symbol: null } : nearestSymbolOf(record, pc);

    const variableItems = [];
    const variableSource = Array.isArray(snapshot.variables) ? snapshot.variables : [];
    for (const metadata of variableSource) {
      if (variableItems.length >= SNAPSHOT_EXCERPT_LIMITS.variables) break;
      // 单个变量最多展示 8 字节：更大的对象只给有界前缀，不把 256B 原样搬给窗口。
      const bounded = {
        ...metadata,
        size: Math.min(Number.isInteger(metadata?.size) && metadata.size > 0 ? metadata.size : 4, 8),
      };
      const decoded = readVariableFromData(captured, bounded, snapshot.elf);
      variableItems.push({
        status: excerptTextOf(decoded.status) ?? 'unknown',
        name: excerptTextOf(decoded.name) ?? excerptTextOf(metadata?.name),
        frame: Number.isInteger(decoded.frame) ? decoded.frame : (Number.isInteger(metadata?.frame) ? metadata.frame : null),
        address: excerptTextOf(decoded.address) ?? excerptTextOf(metadata?.address),
        size: Number.isInteger(decoded.size) ? decoded.size : null,
        value: excerptTextOf(decoded.value),
        symbolMatch: excerptTextOf(decoded.symbolMatch),
        ...Number.isInteger(metadata?.size) && metadata.size > 8 ? { truncatedValue: true } : {},
      });
    }

    const taskItems = [];
    const taskSource = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
    for (const metadata of taskSource) {
      if (taskItems.length >= SNAPSHOT_EXCERPT_LIMITS.tasks) break;
      const decoded = readTasksFromData(captured, metadata, snapshot.elf);
      taskItems.push({
        status: excerptTextOf(decoded.status) ?? 'unknown',
        currentTcbPointer: excerptTextOf(decoded.currentTcbPointer),
        symbolMatch: excerptTextOf(decoded.symbolMatch),
        note: excerptTextOf(decoded.note),
      });
    }

    const memory = [];
    let memoryBudget = SNAPSHOT_EXCERPT_LIMITS.memoryBytes;
    const memorySource = Array.isArray(captured.memory) ? captured.memory : [];
    for (const block of memorySource) {
      if (memory.length >= SNAPSHOT_EXCERPT_LIMITS.memoryBlocks || memoryBudget <= 0) break;
      const length = Number.isInteger(block?.length) ? block.length : 0;
      if (typeof block?.address !== 'string' || length <= 0) continue;
      const take = Math.min(length, SNAPSHOT_EXCERPT_LIMITS.memoryBytesPerBlock, memoryBudget);
      const bytes = blockBytesOf(block, take);
      memory.push({
        address: block.address,
        length,
        capturedBytes: bytes.length,
        bytes,
        truncated: bytes.length < length,
      });
      memoryBudget -= bytes.length;
    }

    const stackValue = isPlainObject(captured.stack) ? captured.stack : null;
    const stackWords = Array.isArray(stackValue?.words) ? stackValue.words : [];
    const stack = stackValue === null ? null : {
      pointer: excerptTextOf(stackValue.pointer),
      depth: stackWords.length,
      words: stackWords.slice(0, SNAPSHOT_EXCERPT_LIMITS.stackWords),
      truncated: stackWords.length > SNAPSHOT_EXCERPT_LIMITS.stackWords,
    };

    const stopId = excerptTextOf(snapshot.stopId);
    const stopEvent = stopId === null ? null
      : (Array.isArray(record.stopEvents) ? record.stopEvents.find((event) => event?.stopId === stopId) ?? null : null)
        ?? (record.stop?.stopId === stopId ? record.stop : null);
    const stop = stopId === null ? null : {
      stopId,
      matched: stopEvent !== null,
      reason: excerptTextOf(stopEvent?.reason),
      at: Number.isFinite(stopEvent?.at) ? stopEvent.at : null,
      source: excerptTextOf(stopEvent?.source),
      ...excerptTextOf(stopEvent?.handle) === null ? {} : { handle: excerptTextOf(stopEvent.handle) },
      ...excerptTextOf(stopEvent?.address) === null ? {} : { address: excerptTextOf(stopEvent.address) },
    };

    const excerpt = {
      available: true,
      snapshotId,
      capturedAt: snapshot.capturedAt,
      expiresAt: snapshot.expiresAt,
      runId: excerptTextOf(snapshot.runId),
      // 运行已切换（reset/新 run）时旧快照仍是历史现场：如实标记，不冒充当前。
      staleRun: snapshot.runId !== record.runId,
      stopId,
      captureStatus: excerptTextOf(snapshot.captureStatus) ?? excerptTextOf(snapshot.completeness) ?? 'unknown',
      completeness: excerptTextOf(snapshot.completeness),
      consistency: isPlainObject(snapshot.consistency) ? { ...snapshot.consistency } : null,
      source: {
        captured: pcValue !== null,
        pc: pcValue,
        pcRegister: pcValue === null ? null : 'pc',
        symbol: nearest.symbol,
        symbolStatus: nearest.status,
        elf: snapshot.elf === null || snapshot.elf === undefined ? null : {
          ref: excerptTextOf(snapshot.elf.ref),
          sha256: excerptTextOf(snapshot.elf.sha256),
          match: isPlainObject(snapshot.elf.match) ? { ...snapshot.elf.match } : null,
        },
        // Host 只解析 ELF 符号表，没有 DWARF/行表：行号与源码上下文如实标未采集。
        line: { available: false, reason: 'no-line-table', note: 'Host 仅解析 ELF 符号表，不含 DWARF/行表' },
        context: null,
      },
      variables: {
        captured: variableSource.length > 0,
        total: variableSource.length,
        truncated: variableSource.length > variableItems.length,
        reason: variableSource.length === 0
          ? (snapshot.elf === null || snapshot.elf === undefined ? 'elf-not-captured' : 'not-requested')
          : null,
        items: variableItems,
      },
      tasks: {
        captured: taskSource.length > 0,
        total: taskSource.length,
        // 集合级截断标记：窗口必须能说清「只显示了前 N 个任务」。
        truncated: taskSource.length > taskItems.length,
        reason: taskSource.length === 0
          ? (snapshot.elf === null || snapshot.elf === undefined ? 'elf-not-captured' : 'not-requested')
          : null,
        items: taskItems,
      },
      registers: {
        captured: registerItems.length > 0,
        total: registerNames.length,
        truncated: registerNames.length > registerItems.length,
        reason: registerItems.length > 0 ? null : 'not-requested',
        items: registerItems,
      },
      memory,
      stack,
      stop,
      missing,
      missingTotal: missingAll.length,
      budgetExhausted: captured.budgetExhausted === true,
      elapsedMs: Number.isFinite(captured.elapsedMs) ? captured.elapsedMs : null,
      limits: { ...SNAPSHOT_EXCERPT_LIMITS },
    };
    excerpt.sizeBytes = jsonBytesOf(excerpt);
    return freezeDeep(excerpt);
  }

  /** 一条操作记录 → 窗口反馈形状（含可选快照/实验摘要）；旧 operationLog 不存在时合成一条。 */
  function operationOf(record, entry, queryNow) {
    const detail = isPlainObject(entry?.detail) ? entry.detail : {};
    const operationId = entry?.operationId ?? null;
    const action = entry?.action ?? 'debug.session.open';
    const phase = entry?.phase ?? record.session.state;
    const coreState = entry?.coreState ?? record.lastCores?.[0]?.state ?? 'unknown';
    let restore = entry?.restore ?? detail.restoreStatus ?? detail.restore
      ?? record.lastRestore ?? (record.stop ? 'unknown' : 'none');
    if (restore !== null && typeof restore === 'object') restore = restore.status ?? 'unknown';
    const observedAt = Number.isFinite(detail.observedAt)
      ? detail.observedAt
      : (Number.isFinite(entry?.observedAt) ? entry.observedAt : (record.lastAt ?? record.openedAt));
    const snapshotId = textOf(detail.snapshotId);
    const snapshot = snapshotStatusOf(snapshotId, queryNow);
    const experimentId = textOf(detail.experimentId);
    let evidenceRef;
    if (snapshotId !== null) {
      evidenceRef = {
        kind: 'snapshot',
        snapshotId,
        sessionId: record.session.sessionId,
        operationId,
        capturedAt: observedAt,
        observedAt,
        expiresAt: snapshot.snapshotExpiresAt,
        expired: snapshot.expired,
        ...snapshot.expiredReason === null ? {} : { reason: snapshot.expiredReason },
      };
    } else {
      evidenceRef = {
        kind: 'operation',
        operationId,
        sessionId: record.session.sessionId,
        observedAt,
      };
    }
    const stale = queryNow - observedAt > 5_000;
    const staleReason = stale ? 'observed-older-than-5s' : null;
    const text = `[dbg] op=${operationId ?? '-'} · action=${action} · phase=${phase} · core=${coreState}`
      + ` · restore=${restore} · session=${record.session.sessionId} · source=real${snapshot.expired ? ' · expired' : ''}`;
    const result = {
      operationId,
      action,
      phase,
      coreState,
      restore,
      snapshotId,
      snapshotState: snapshot.snapshotState,
      expired: snapshot.expired,
      expiredReason: snapshot.expiredReason,
      snapshotExpiresAt: snapshot.snapshotExpiresAt,
      observedAt,
      hostTime: observedAt,
      stale,
      staleReason,
      sessionId: record.session.sessionId,
      generation: record.generation,
      runId: record.runId,
      source: 'real',
      simulated: false,
      captureStatus: detail.captureStatus ?? null,
      before: detail.before ?? null,
      after: detail.after ?? null,
      stopId: detail.stopId ?? null,
      error: detail.error ?? null,
      warning: detail.warning ?? null,
      evidenceRef,
    };
    return {
      text,
      hostTime: observedAt,
      observedAt,
      source: 'debug',
      sessionId: record.session.sessionId,
      // 无 operationId 的操作（旧/替代调用）用 Host 侧稳定键，窗口据此合并阶段推进。
      operationKey: entry?.key ?? null,
      operationId,
      action,
      phase,
      coreState,
      restore,
      step: 1,
      steps: 1,
      simulated: false,
      stale,
      staleReason,
      snapshotId,
      snapshotState: snapshot.snapshotState,
      expired: snapshot.expired,
      expiredReason: snapshot.expiredReason,
      snapshotExpiresAt: snapshot.snapshotExpiresAt,
      captureStatus: detail.captureStatus ?? null,
      before: detail.before ?? null,
      after: detail.after ?? null,
      stopId: detail.stopId ?? null,
      error: detail.error ?? null,
      warning: detail.warning ?? null,
      evidenceRef,
      result,
      snapshotExcerpt: snapshotId === null ? null : excerptOfSnapshot(record, snapshotId, queryNow),
      experimentExcerpt: experimentId === null ? null : excerptOfExperiment(record, experimentId),
    };
  }

  /**
   * PR-B：当前有效的本机人工接管。绑定 sessionId + generation；会话关闭/代次变化后旧接管
   * 自动视为失效，调用方必须重新确认（stale_session），不沿用旧授权。
   */
  function activeTakeoverOf(record) {
    const takeover = record?.takeover;
    if (!isPlainObject(takeover) || takeover.active !== true) return null;
    if (record.session?.state !== 'open') return null;
    if (takeover.sessionId !== record.session?.sessionId || takeover.generation !== record.generation) return null;
    return takeover;
  }

  function acceptedOperationSafeNow() {
    try {
      const value = now();
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  function acceptedOperationScopeSignature(projectKey, physical, sessionIds) {
    const physicalPart = [...(physical ?? [])].sort().join(',');
    const sessionPart = [...(sessionIds ?? [])].sort().join(',');
    return `${projectKey ?? '*'}|p:${physicalPart}|s:${sessionPart}`;
  }

  function acceptedOperationScopeMatches(scope, record, recordPhysical, recordSessions) {
    if (scope.global === true) return true;
    let matched = false;
    if (scope.projectKey === null || scope.projectKey === record.projectKey) {
      for (const id of scope.sessionIds) {
        if (recordSessions.has(id)) { matched = true; break; }
      }
    }
    if (!matched && scope.physical.size > 0) {
      for (const key of scope.physical) {
        if (recordPhysical.has(key)) { matched = true; break; }
      }
    }
    return matched;
  }

  function addAcceptedOperationGlobalGap(reason) {
    const at = acceptedOperationSafeNow();
    if (acceptedOperationGlobalGap === null) {
      acceptedOperationGlobalGap = { reason, count: 1, at };
      return;
    }
    acceptedOperationGlobalGap.count += 1;
    acceptedOperationGlobalGap.reason = reason;
    acceptedOperationGlobalGap.at = at;
  }

  function addAcceptedOperationGap({
    projectKey = null,
    physical = null,
    sessionIds = null,
    reason = 'accepted-operation-ledger-overflow',
    global = false,
  } = {}) {
    try {
      const physicalKeys = physical instanceof Set ? physical : new Set(physical ?? []);
      const sessionKeys = sessionIds instanceof Set ? sessionIds : new Set(sessionIds ?? []);
      if (global || (physicalKeys.size === 0 && sessionKeys.size === 0)) {
        addAcceptedOperationGlobalGap(reason);
        return;
      }
      const signature = acceptedOperationScopeSignature(projectKey, physicalKeys, sessionKeys);
      const existing = acceptedOperationGaps.get(signature);
      if (existing !== undefined) {
        existing.count += 1;
        existing.reason = reason;
        existing.at = acceptedOperationSafeNow();
        return;
      }
      if (acceptedOperationGaps.size >= ACCEPTED_OPERATION_GAP_LIMIT) {
        addAcceptedOperationGlobalGap('accepted-operation-ledger-gap-overflow');
        return;
      }
      acceptedOperationGaps.set(signature, {
        projectKey,
        physical: new Set(physicalKeys),
        sessionIds: new Set(sessionKeys),
        reason,
        count: 1,
        at: acceptedOperationSafeNow(),
      });
    } catch {
      addAcceptedOperationGlobalGap('accepted-operation-ledger-gap-write-failed');
    }
  }

  /**
   * 记账无法完成（trackAcceptedOperation / beginAcceptedOperation 异常、目标无法定位）时
   * 必须留下证据缺口，不能把“没记上”当成“没有操作”。暴露给动作层兜底调用。
   */
  function noteAcceptedOperationGap(target = null, reason = 'accepted-operation-ledger-write-failed') {
    try {
      const raw = isPlainObject(target) ? target : {};
      let keys = null;
      try {
        keys = takeoverKeysOfTarget(raw);
      } catch {
        keys = null;
      }
      if (keys === null || (keys.physical.size === 0 && keys.sessionIds.size === 0)) {
        addAcceptedOperationGlobalGap(reason);
        return false;
      }
      const projectKey = textOf(raw.projectKey)
        ?? (raw.scope?.level === 'project' ? textOf(raw.scope.projectKey) : null);
      addAcceptedOperationGap({
        projectKey,
        physical: keys.physical,
        sessionIds: keys.sessionIds,
        reason,
        global: false,
      });
      return true;
    } catch {
      addAcceptedOperationGlobalGap('accepted-operation-ledger-gap-write-failed');
      return false;
    }
  }

  function recordSettledOperationEvidence(entry, evidence) {
    if (evidence !== 'transport-confirmed' && evidence !== 'device-executed') return;
    try {
      const signature = acceptedOperationScopeSignature(entry.projectKey, entry.physical, entry.sessionIds);
      const existing = settledOperationEvidence.get(signature);
      if (existing !== undefined) {
        // 同一范围里只要出现过仅传输确认，就保留较弱的完成证据级别，不冒充设备级完成。
        if (existing.evidence !== 'transport-confirmed' && evidence === 'transport-confirmed') {
          existing.evidence = 'transport-confirmed';
        }
        existing.at = acceptedOperationSafeNow();
        return;
      }
      if (settledOperationEvidence.size >= ACCEPTED_OPERATION_LIMIT) {
        addAcceptedOperationGap({
          projectKey: entry.projectKey,
          physical: entry.physical,
          sessionIds: entry.sessionIds,
          reason: 'accepted-operation-evidence-overflow',
        });
        return;
      }
      settledOperationEvidence.set(signature, {
        projectKey: entry.projectKey,
        physical: new Set(entry.physical),
        sessionIds: new Set(entry.sessionIds),
        evidence,
        at: acceptedOperationSafeNow(),
      });
    } catch {
      addAcceptedOperationGap({
        projectKey: entry?.projectKey ?? null,
        physical: entry?.physical ?? null,
        sessionIds: entry?.sessionIds ?? null,
        reason: 'accepted-operation-evidence-write-failed',
      });
    }
  }

  /**
   * item 253：登记一笔已接受、尚未结算的设备操作（串口/SSH 写入与烧录等）。
   * 返回幂等的结算控制器；操作在未确认完成/失败时保留证据，溢出淘汰会留下按设备归属的缺口。
   * 只做可观测记账，不取消、不阻塞、不改变既有自然完成语义。
   */
  function trackAcceptedOperation(target = {}, meta = {}) {
    let raw = null;
    try {
      raw = isPlainObject(target) ? target : {};
      const keys = takeoverKeysOfTarget(raw);
      if (keys.physical.size === 0 && keys.sessionIds.size === 0) {
        // 目标范围都无法定位时不能静默当作无操作：留下全局未知缺口。
        addAcceptedOperationGlobalGap('accepted-operation-ledger-target-unknown');
        return null;
      }
      const id = ++acceptedOperationSequence;
      const projectKey = textOf(raw.projectKey)
        ?? (raw.scope?.level === 'project' ? textOf(raw.scope.projectKey) : null);
      const entry = {
        id,
        kind: textOf(meta.kind) ?? textOf(meta.action) ?? 'operation',
        action: textOf(meta.action) ?? null,
        projectKey,
        sessionId: textOf(meta.sessionId) ?? textOf(raw.sessionId) ?? textOf(raw.devSessionId) ?? null,
        startedAt: Number.isFinite(meta.startedAt) ? meta.startedAt : now(),
        physical: keys.physical,
        sessionIds: keys.sessionIds,
        phase: 'active',
        evidence: 'accepted',
        reason: null,
        updatedAt: now(),
      };
      acceptedOperations.set(id, entry);
      if (acceptedOperations.size > ACCEPTED_OPERATION_LIMIT) {
        const oldestId = acceptedOperations.keys().next().value;
        if (oldestId !== undefined && oldestId !== id) {
          const evicted = acceptedOperations.get(oldestId);
          acceptedOperations.delete(oldestId);
          if (evicted !== undefined) {
            // 淘汰未结算记录不得等同于已解决：为受影响设备范围留下持久缺口。
            addAcceptedOperationGap({
              projectKey: evicted.projectKey,
              physical: evicted.physical,
              sessionIds: evicted.sessionIds,
              reason: 'accepted-operation-ledger-overflow',
            });
          }
        }
      }
      let finalized = false;
      const finalize = (phase, evidence, reason) => {
        if (finalized) return;
        finalized = true;
        if (phase === 'settled') {
          acceptedOperations.delete(id);
          if (evidence !== 'not-submitted') recordSettledOperationEvidence(entry, evidence);
          return;
        }
        entry.phase = phase;
        entry.evidence = typeof evidence === 'string' && evidence !== '' ? evidence : 'unverified';
        entry.reason = typeof reason === 'string' && reason !== '' ? reason : null;
        entry.updatedAt = now();
      };
      const handle = {
        /** 动作层是否仍处于在途（用于 finally 兜底，不覆盖已交接给完成证据的状态）。 */
        isActive() {
          return !finalized && entry.phase === 'active';
        },
        /** 全部结算且有真实完成证据：销账。 */
        settle(evidence = 'device-executed') {
          finalize('settled', evidence, null);
        },
        /** 尚未提交任何字节（排队被拒/守卫命中/未执行）：不留待结算记录。 */
        abandon() {
          finalize('settled', 'not-submitted', null);
        },
        /** 本地请求已返回，但缺少传输或设备执行完成确认：保留为未证实（未知），不得冒充静稳。 */
        unconfirm(reason = 'completion-unverified', evidence = 'local-request') {
          finalize('unconfirmed', evidence, reason);
        },
        /** 已提交后失败/超时/取消：保留失败证据，避免下一次观测误报静稳。 */
        fail(reason = 'operation-failed', evidence = 'local-request') {
          finalize('failed', evidence, reason);
        },
        /** 操作仍在途，但本地请求已返回且等待真实传输回调确认。 */
        awaitingCompletion(reason = 'transport-confirmation-pending') {
          if (finalized) return;
          entry.phase = 'awaiting-transport';
          entry.evidence = 'local-request';
          entry.reason = reason;
          entry.updatedAt = now();
        },
        /** 绑定真实传输完成 Promise：成功才销账，失败保留未结算证据。 */
        trackCompletion(completion, { evidence = 'transport-confirmed' } = {}) {
          if (completion === null || completion === undefined || typeof completion.then !== 'function') {
            finalize('settled', evidence, null);
            return;
          }
          handle.awaitingCompletion();
          completion.then((outcome) => {
            if (outcome?.ok === true) {
              finalize('settled', evidence, null);
              return;
            }
            const code = typeof outcome?.error?.code === 'string' && outcome.error.code !== ''
              ? outcome.error.code
              : 'transport-write-failed';
            finalize('failed', 'transport-failed', code);
          }, (error) => {
            finalize(
              'failed',
              'transport-failed',
              typeof error?.code === 'string' && error.code !== '' ? error.code : 'transport-write-failed',
            );
          });
        },
      };
      return handle;
    } catch {
      // 记账失败不能反噬业务动作；留下同类证据缺口，观测保持 unknown，不冒充静稳。
      noteAcceptedOperationGap(raw, 'accepted-operation-ledger-write-failed');
      return null;
    }
  }

  function takeoverEvidenceFreshnessOf(record) {
    if (record?.session?.state !== 'open') return { fresh: false, reason: 'session-not-open' };
    if (record.link?.state === 'offline') return { fresh: false, reason: 'link-offline' };
    const observedAt = Number.isFinite(record.observedAt) ? record.observedAt : record.openedAt;
    if (!Number.isFinite(observedAt)) return { fresh: false, reason: 'observation-missing' };
    if (now() - observedAt > 5_000) return { fresh: false, reason: 'observation-stale' };
    return { fresh: true, reason: null };
  }

  /** 当前设备冲突面仍未结算的已接受操作（只读、按项目/物理键归属）。 */
  function acceptedOperationsObservationOf(record, freshness, observedAt) {
    let unsettled = [];
    let matchedGap = null;
    let settledEvidence = null;
    try {
      const recordPhysical = takeoverPhysicalKeysOfRecord(record);
      const recordSessions = takeoverSessionKeysOfRecord(record);
      for (const operation of acceptedOperations.values()) {
        if (!acceptedOperationScopeMatches(operation, record, recordPhysical, recordSessions)) continue;
        unsettled.push(Object.freeze({
          kind: operation.kind,
          action: operation.action,
          sessionId: operation.sessionId,
          startedAt: Number.isFinite(operation.startedAt) ? operation.startedAt : null,
          phase: operation.phase ?? 'active',
          evidence: operation.evidence ?? 'accepted',
          reason: operation.reason ?? null,
        }));
      }
      if (acceptedOperationGlobalGap !== null) {
        matchedGap = acceptedOperationGlobalGap;
      } else {
        for (const gap of acceptedOperationGaps.values()) {
          if (acceptedOperationScopeMatches(gap, record, recordPhysical, recordSessions)) {
            matchedGap = gap;
            break;
          }
        }
      }
      for (const item of settledOperationEvidence.values()) {
        if (!acceptedOperationScopeMatches(item, record, recordPhysical, recordSessions)) continue;
        if (item.evidence === 'transport-confirmed') {
          settledEvidence = 'transport-confirmed';
          break;
        }
        if (item.evidence === 'device-executed') settledEvidence = 'device-executed';
      }
    } catch {
      return Object.freeze({
        state: 'unknown',
        settled: null,
        pending: null,
        unsettled: Object.freeze([]),
        evidence: null,
        observedAt,
        source: ACCEPTED_OPERATION_SOURCE,
        reason: 'ledger-read-failed',
      });
    }
    const pending = unsettled.length;
    if (matchedGap !== null) {
      const isGlobal = matchedGap === acceptedOperationGlobalGap;
      return Object.freeze({
        state: 'unknown',
        settled: null,
        pending,
        unsettled: Object.freeze(unsettled),
        evidence: null,
        observedAt,
        source: ACCEPTED_OPERATION_SOURCE,
        reason: matchedGap.reason ?? 'accepted-operation-ledger-gap',
        gap: Object.freeze({
          reason: matchedGap.reason ?? null,
          count: matchedGap.count ?? null,
          at: matchedGap.at ?? null,
          scope: isGlobal ? 'global' : 'target',
        }),
      });
    }
    if (pending > 0) {
      const active = unsettled.some((operation) => operation.phase === 'active');
      if (active) {
        return Object.freeze({
          state: 'pending',
          settled: false,
          pending,
          unsettled: Object.freeze(unsettled),
          evidence: null,
          observedAt,
          source: ACCEPTED_OPERATION_SOURCE,
          reason: null,
        });
      }
      const unconfirmed = unsettled.find((operation) => operation.reason !== null);
      return Object.freeze({
        state: 'unknown',
        settled: null,
        pending,
        unsettled: Object.freeze(unsettled),
        evidence: null,
        observedAt,
        source: ACCEPTED_OPERATION_SOURCE,
        reason: unconfirmed?.reason ?? 'completion-unverified',
      });
    }
    if (freshness.fresh === true && observedAt !== null) {
      return Object.freeze({
        state: 'settled',
        settled: true,
        pending: 0,
        unsettled: Object.freeze([]),
        evidence: settledEvidence ?? 'none',
        observedAt,
        source: ACCEPTED_OPERATION_SOURCE,
        reason: null,
      });
    }
    return Object.freeze({
      state: 'unknown',
      settled: null,
      pending: 0,
      unsettled: Object.freeze([]),
      evidence: null,
      observedAt,
      source: ACCEPTED_OPERATION_SOURCE,
      reason: freshness.reason ?? 'evidence-unverified',
    });
  }

  /** 观测/事件投影中的接管摘要（不含进程内私有字段）。 */
  function takeoverObservationOf(record, { fresh = undefined, reason = undefined } = {}) {
    const takeover = activeTakeoverOf(record);
    if (takeover === null) return null;
    const freshness = fresh === undefined
      ? takeoverEvidenceFreshnessOf(record)
      : { fresh: fresh === true, reason: reason ?? null };
    const observedAt = Number.isFinite(now()) ? now() : null;
    const operations = acceptedOperationsObservationOf(record, freshness, observedAt);
    return Object.freeze({
      active: true,
      actor: 'human',
      kind: 'shell',
      sessionId: record.session.sessionId,
      generation: record.generation,
      handoffId: typeof takeover.handoffId === 'string' && takeover.handoffId !== '' ? takeover.handoffId : null,
      measurement: {
        point: typeof takeover.measurement?.point === 'string' && takeover.measurement.point !== ''
          ? takeover.measurement.point
          : null,
        intent: typeof takeover.measurement?.intent === 'string' && takeover.measurement.intent !== ''
          ? takeover.measurement.intent
          : null,
      },
      acquiredAt: Number.isFinite(takeover.acquiredAt) ? takeover.acquiredAt : null,
      settled: operations.settled,
      acceptedOperations: operations,
    });
  }

  /**
   * 只读观测投影：把调试会话的内部状态压成可序列化摘要，供 sessions.list / /events
   * sessions.reset 与后续只读「列出调试会话」入口共用同一份数据源。
   *
   * 只读内存记录，不触碰适配器、进程或目标；不含宿主绝对路径、探针定位器或适配器句柄。
   * `scope` 是唯一可见性判据：项目级只返回本项目会话，global 才列全部。
   */
  function debugSessionObservationOf(record) {
    const sessionId = record.session.sessionId;
    const internal = record.session.state;
    // 先取真实 link/进程证据（可能同步把核标 stale/unknown），再读 core 快照。
    const linkEvidence = linkEvidenceOf(record);
    const core0 = record.lastCores?.[0] ?? {
      core: 0, state: 'unknown', source: DEBUG_OPENOCD_SOURCE, observedAt: null, reason: 'not-observed',
    };
    const cpuState = typeof core0.state === 'string' && core0.state !== '' ? core0.state : 'unknown';
    const observedAt = Number.isFinite(record.observedAt) ? record.observedAt : record.openedAt;
    const linkState = linkEvidence?.state === 'offline'
      ? 'offline'
      : (internal === 'open' ? 'online' : (internal === 'closed' ? 'offline' : 'unknown'));
    const offline = linkState === 'offline';
    const link = Object.freeze({
      state: linkState,
      source: linkEvidence?.source ?? DEBUG_OPENOCD_SOURCE,
      reason: linkState === 'offline' ? (linkEvidence?.reason ?? null) : null,
      probeRef: linkEvidence?.probeRef ?? record.probeRef ?? null,
      probePresent: linkState === 'offline'
        ? linkEvidence?.probePresent === true
        : (internal === 'open' ? linkEvidence?.probePresent !== false : false),
      observedAt: Number.isFinite(linkEvidence?.observedAt)
        ? linkEvidence.observedAt
        : (Number.isFinite(observedAt) ? observedAt : null),
    });
    const stale = offline || (Number.isFinite(observedAt) && now() - observedAt > 5_000);
    const observationAgeStale = Number.isFinite(observedAt) && now() - observedAt > 5_000;
    const takeoverEvidenceReason = offline
      ? 'link-offline'
      : (observationAgeStale ? 'observation-stale' : (Number.isFinite(observedAt) ? null : 'observation-missing'));
    const takeoverEvidenceFresh = !offline && !stale && Number.isFinite(observedAt);
    const reservation = reservationOfRecord(record);
    const occupancy = reservation === null
      ? 'unknown'
      : (reservation.state === 'active' || reservation.state === 'opening'
        ? 'busy'
        : (reservation.state === 'unknown' ? 'unknown' : 'idle'));
    const agent = typeof record.owner?.agent === 'string' && record.owner.agent !== ''
      ? record.owner.agent
      : null;
    const cpuStale = core0.stale === true;
    const projection = Object.freeze({
      sessionId,
      devSessionId: record.devSessionId ?? sessionId,
      channelId: record.channelId ?? `${sessionId}:${CHANNEL_ROLE.DEBUG}`,
      projectKey: record.projectKey,
      deviceRef: record.deviceId,
      probeRef: record.probeRef ?? null,
      state: internal,
      generation: record.generation,
      cpu: Object.freeze({
        state: cpuState,
        halted: cpuState === 'halted' && !cpuStale,
        source: typeof core0.source === 'string' && core0.source !== '' ? core0.source : DEBUG_OPENOCD_SOURCE,
        observedAt: Number.isFinite(core0.observedAt) ? core0.observedAt : null,
        ...(cpuStale ? { stale: true } : {}),
        ...(typeof core0.reason === 'string' && core0.reason !== '' ? { reason: core0.reason } : {}),
        ...(typeof core0.lastKnownState === 'string' ? { lastKnownState: core0.lastKnownState } : {}),
        ...(Number.isFinite(core0.offlineObservedAt) ? { offlineObservedAt: core0.offlineObservedAt } : {}),
      }),
      cpuHalted: cpuState === 'halted' && !cpuStale,
      link,
      stale,
      occupancy,
      agent,
      owner: Object.freeze({ ...record.owner }),
      takeover: takeoverObservationOf(record, {
        fresh: takeoverEvidenceFresh,
        reason: takeoverEvidenceReason,
      }),
      openedAt: Number.isFinite(record.openedAt) ? record.openedAt : null,
      observedAt: Number.isFinite(record.observedAt) ? record.observedAt : null,
    });
    syncPersistentDebugState(record, projection);
    return projection;
  }

  /** 当前仍打开（未关闭）的调试会话观察列表；关闭后的会话不进此列表。 */
  function listSessionObservations({ scope } = {}) {
    const resolved = requireScope(scope);
    const rows = [];
    for (const record of sessions.values()) {
      if (!entryVisible({ projectKey: record.projectKey }, resolved)) continue;
      const observation = debugSessionObservationOf(record);
      rows.push(observation);
      syncDebugStateEvent(record, {
        cause: observation.link?.state === 'offline' ? (observation.link.reason ?? 'link-offline') : null,
        observation,
      });
    }
    return rows;
  }

  /**
   * 窗口同源摘要：只读本服务最近操作的结构化结果与真实观测时间，交给既有
   * `devices.state.recent.feedback` 显示；不新增调试卡/DOM/第二条日志。
   *
   * S11：`observedAt/hostTime` 固定为该操作完成时的记录，不随查询时钟重取 now；
   * snapshotId/evidenceRef 与过期/淘汰状态按快照存储核对，不借用视图 `view.stale`。
   * v1.3 B1：附加有界 `snapshotExcerpt`（源码/变量/寄存器/内存/停止原因/完整性）。
   */
  function feedbackFor({ projectKey, deviceId, now: at } = {}) {
    if (typeof projectKey !== 'string' || projectKey.trim() === ''
      || typeof deviceId !== 'string' || deviceId.trim() === '') return null;
    pruneHistory();
    let latest = null;
    for (const record of [...sessions.values(), ...closedSessions.values()]) {
      if (record.projectKey !== projectKey || record.deviceId !== deviceId) continue;
      if (latest === null || (record.lastAt ?? record.openedAt) > (latest.lastAt ?? latest.openedAt)) latest = record;
    }
    if (latest === null) return null;
    const queryNow = Number.isFinite(at) ? at : now();
    const log = Array.isArray(latest.operationLog) ? latest.operationLog : [];
    const entry = log.length > 0
      ? log[log.length - 1]
      : {
        key: `auto:${latest.session.sessionId}:0`,
        operationId: latest.lastOperationId ?? null,
        action: latest.lastAction ?? 'debug.session.open',
        phase: latest.lastPhase ?? latest.session.state,
        observedAt: latest.lastAt ?? latest.openedAt,
        coreState: latest.lastCores?.[0]?.state ?? 'unknown',
        restore: latest.lastRestore ?? (latest.stop ? 'unknown' : 'none'),
        detail: isPlainObject(latest.lastDetail) ? latest.lastDetail : {},
      };
    return operationOf(latest, entry, queryNow);
  }

  /**
   * 有界操作列表（N1）：窗口 2s 轮询漏掉的快速操作仍能按 operationId 回看；
   * 每条操作按需附带同一份 `snapshotExcerpt`/`experimentExcerpt`，并有总字节预算。
   * 只读会话记录/快照/实验的内存副本，不新建会话、不发命令、不调用 `debug.command`。
   */
  function operationsFor({ projectKey, deviceId, now: at, limit } = {}) {
    if (typeof projectKey !== 'string' || projectKey.trim() === ''
      || typeof deviceId !== 'string' || deviceId.trim() === '') return null;
    pruneHistory();
    const queryNow = Number.isFinite(at) ? at : now();
    const max = Number.isInteger(limit)
      ? Math.max(1, Math.min(limit, SHELL_OPERATION_LIMIT))
      : SHELL_OPERATION_LIMIT;
    const records = [...sessions.values(), ...closedSessions.values()]
      .filter((record) => record.projectKey === projectKey && record.deviceId === deviceId)
      .sort((left, right) => (right.lastAt ?? right.openedAt) - (left.lastAt ?? left.openedAt));
    // P2：`operationTotal` 包含已被环形上限挤掉的旧操作（旧记录没有该字段时按
    // 「当前日志条数 + 已挤掉条数」回退），所以 total 永远是原始操作数，不是截断后的条数。
    const total = records.reduce((sum, record) => {
      const log = Array.isArray(record.operationLog) ? record.operationLog : [];
      const dropped = Number.isInteger(record.operationDropped) ? record.operationDropped : 0;
      return sum + (Number.isInteger(record.operationTotal) ? record.operationTotal : log.length + dropped);
    }, 0);
    const operations = [];
    let excerptBytes = 0;
    for (const record of records) {
      const log = Array.isArray(record.operationLog) ? record.operationLog : [];
      for (let index = log.length - 1; index >= 0; index -= 1) {
        if (operations.length >= max) break;
        const value = operationOf(record, log[index], queryNow);
        const excerptSize = Number.isFinite(value.snapshotExcerpt?.sizeBytes)
          ? value.snapshotExcerpt.sizeBytes
          : 0;
        // 总预算保护：快照摘要按新→旧装填，超预算的旧条目只留元数据。
        if (excerptSize > 0 && excerptBytes + excerptSize > 16 * 1024) {
          operations.push(Object.freeze({ ...value, snapshotExcerpt: null, excerptOmitted: true }));
        } else {
          excerptBytes += excerptSize;
          operations.push(value);
        }
      }
      if (operations.length >= max) break;
    }
    return Object.freeze({
      operations: Object.freeze(operations),
      truncated: total > operations.length,
      omitted: Math.max(0, total - operations.length),
      limit: max,
      total,
    });
  }

  function stats() {
    const historyBytes = pruneHistory();
    const traceList = [...traces.values()];
    const experimentList = [...experiments.values()];
    const planList = [...plans.values()];
    const activeTimers = traceList.reduce((total, trace) => total + (trace.timer === null ? 0 : 1), 0)
      + experimentList.reduce((total, experiment) => total + (experiment.timer === null ? 0 : 1), 0);
    const traceBytes = traceList.reduce((sum, trace) => sum + jsonBytesOf(trace.events), 0);
    const experimentBytes = experimentList.reduce((sum, experiment) => sum + jsonBytesOf({ events: experiment.events, result: experiment.result }), 0);
    const planBytes = planList.reduce((sum, plan) => sum + jsonBytesOf({ normalized: plan.normalized, missingConditions: plan.missingConditions, grant: plan.grant }), 0);
    const reservationState = reservationCounts();
    return {
      enabled: active,
      gate: active ? 'enabled' : (gateProblem ?? 'enabled=false'),
      opening: reservationState.opening > 0,
      sessions: sessions.size,
      reservations: reservationState.total,
      reservationStates: reservationState,
      admission: {
        sessionBudget: { ...admissionBudgets.sessionBudget },
        portGroupBudget: { ...admissionBudgets.portGroupBudget },
        used: reservationState.total,
      },
      closedSessions: closedSessions.size,
      snapshots: snapshots.size,
      traces: traceList.filter((trace) => trace.state === 'running').length,
      activeTraces: traceList.filter((trace) => trace.state === 'running').length,
      totalTraces: traceList.length,
      plans: planList.length,
      experiments: experimentList.filter((experiment) => !isTerminalExperiment(experiment)).length,
      activeExperiments: experimentList.filter((experiment) => !isTerminalExperiment(experiment)).length,
      totalExperiments: experimentList.length,
      timers: activeTimers,
      activeTimers,
      historyBytes,
      traceBytes,
      experimentBytes,
      planBytes,
      subscriptions: traceList.filter((trace) => trace.state === 'running').length
        + experimentList.filter((experiment) => !isTerminalExperiment(experiment)).length,
      buffers: {
        traces: traceBytes,
        experiments: experimentBytes,
        plans: planBytes,
        total: historyBytes,
      },
      requests: requestCache.size,
      discoveredSelections: discoveredProbeIdentities.size,
      discoveryLookup: {
        lookups: discoveryLookupStats.lookups,
        fallbackScans: discoveryLookupStats.fallbackScans,
        scannedEntries: discoveryLookupStats.scannedEntries,
        staleWritebacksRejected: discoveryLookupStats.staleWritebacksRejected,
      },
      // N5：所有经 DebugSession 的在途请求（含 state 刷新与 run 前 state/targets 复核）统一可观测；
      // close 清理自身的断点/观察点移除也算在内，close 完成后应回到 0。
      inFlightSessionCommands: [...sessions.values()].filter((record) => record.inFlight !== null).length,
      ledgerEntries: ledgerEntries.size,
      ledgerPersistError: ledgerPersistError === null ? null : { ...ledgerPersistError },
      ledgerLoadError: ledgerLoadError === null ? null : { ...ledgerLoadError },
      limits: {
        maxTracesPerSession: DEBUG_LIMITS.maxTracesPerSession,
        maxRetainedTraces: DEBUG_LIMITS.maxRetainedTraces,
        maxRetainedPlans: DEBUG_LIMITS.maxRetainedPlans,
        maxRetainedExperiments: DEBUG_LIMITS.maxRetainedExperiments,
        maxHistoryBytes: DEBUG_LIMITS.maxHistoryBytes,
        traceRetentionMs: DEBUG_LIMITS.traceRetentionMs,
        experimentRetentionMs: DEBUG_LIMITS.experimentRetentionMs,
        planRetentionMs: DEBUG_LIMITS.planRetentionMs,
      },
    };
  }

  async function dispose() {
    disposing = true;
    const results = [];
    for (const record of [...sessions.values()]) {
      const scope = record.scope;
      const ctx = { scope, identity: record.owner, client: null, operationId: null };
      let pending = record.closePromise;
      if (pending === null) {
        record.closing = true;
        pending = performClose(ctx, { reason: 'host-shutdown' }, scope, record);
        record.closePromise = pending;
      }
      results.push(await pending);
    }
    // Host 关闭收尾：已关闭的预占已在 performClose 归还；仍保留的 unknown/在途条目随实例销毁清空。
    reservations.clear();
    for (const lock of [...debugPhysicalLocks.values()]) releasePhysicalPortLock(lock);
    debugPhysicalLocks.clear();
    for (const trace of traces.values()) stopTrace(trace, 'host-shutdown');
    for (const experiment of experiments.values()) cancelExperiment(experiment, 'host-shutdown');
    for (const plan of plans.values()) {
      if (plan.state === 'planned' || plan.state === 'armed') plan.state = 'cancelled';
    }
    // close/dispose 后不无限保留历史：释放自有订阅与定时器后清空本实例历史；台账只移除本实例条目。
    for (const trace of traces.values()) {
      if (trace.timer !== null) { clearTimeout(trace.timer); trace.timer = null; }
    }
    for (const experiment of experiments.values()) {
      if (experiment.timer !== null) { clearTimeout(experiment.timer); experiment.timer = null; }
    }
    traces.clear();
    sourceTraces.clear();
    plans.clear();
    experiments.clear();
    snapshots.clear();
    closedSessions.clear();
    acceptedOperations.clear();
    acceptedOperationGaps.clear();
    settledOperationEvidence.clear();
    acceptedOperationGlobalGap = null;
    for (const devSessionId of [...registeredDebugChannels]) unregisterDebugChannel(devSessionId);
    // 未确认/部分/恢复失败台账跨重启保留：只把本实例仍在途项降级为 unknown，不删除未决项。
    for (const [key, entry] of [...ledgerEntries.entries()]) {
      if (entry.state === 'running') {
        ledgerEntries.set(key, {
          ...entry,
          instanceId,
          state: 'unknown',
          outcome: 'host-disposed-in-flight',
          code: 'state_unknown',
          reason: 'host-disposed-in-flight',
          reconciledAt: now(),
          reconcileReason: 'host-disposed-in-flight',
        });
      }
    }
    requestCache.clear();
    handoffArchive.clear();
    if (stopClientRevocationObserver !== null) {
      try { stopClientRevocationObserver(); } catch { /* 取消订阅失败不阻塞关闭 */ }
      stopClientRevocationObserver = null;
    }
    discoveredProbeIdentities.clear();
    invalidatedProbeIdentities.clear();
    if (ownsLedger) {
      persistRequestLedger();
      ownsLedger = false;
      unlinkSync(lockFile);
    }
    const failed = results.filter((result) => result?.ok !== true);
    return { ok: failed.length === 0, sessions: results.length, results, failed: failed.length };
  }
  if (!deferLedger) acquireLedger();
  function setEvents(next) {
    eventBus = next !== null && typeof next === 'object' && typeof next.publish === 'function' ? next : null;
    for (const record of sessions.values()) {
      if (eventBus === null) stopAdapterWatchdog(record);
      else startAdapterWatchdog(record);
    }
  }
  if (persistentStore !== null && serial !== null && typeof serial?.setDebugObservationSource === 'function') {
    serial.setDebugObservationSource({ listSessionObservations });
  }
  return Object.freeze({
    command, feedbackFor, operationsFor, listSessionObservations, shellTakeover,
    findTakeoverConflict, hasActiveTakeover, trackAcceptedOperation, noteAcceptedOperationGap,
    setEvents, stats, dispose, deviceClaims: claimStore,
  });
}

/** 供测试直接验证样本口径（A6 的纯计算部分）。 */
export { summarizeExperiment };
