/**
 * 批次 1A：Host 内部动作（`devices.*` / `runs.*`）。
 *
 * 这些名字**不在** `host/protocol.js` 的 41 个冻结动作里，也**不对应任何 MCP 工具**：
 * 上位 §6 要求新能力先映射到 Host 内部语义，再决定 MCP 是否增加入口。它们只通过
 * `createActionDispatcher().dispatchInternal()` 调用，`/rpc` 与 MCP 面看不到；
 * 参数校验、令牌作用域、失败信封与审计仍然复用现有动作层。
 *
 * 动作清单：
 *
 * | 内部动作 | 输入 | 返回 |
 * |---|---|---|
 * | `devices.list` | `{}`（作用域由令牌给） | 设备/绑定/端点/六轴 + 未绑定端点 |
 * | `devices.state` | `{deviceId}` | 单设备状态、候选/历史、控制判据 |
 * | `runs.create` | `{deviceRefs[] | deviceId, sessionId?, bootEpoch?, evidenceRefs?}` | runId + 运行记录 |
 * | `runs.evidence` | `{runId}` | 运行记录 + 证据引用（日志/raw 游标） |
 *
 * 证据引用只接受 `logs.read` / `serial.raw.read` 的游标形状，不携带宿主路径。
 * `runs.create` 落一条主机级审计（`host-audit.json`），写盘失败不改变动作结果。
 *
 * L3：只 import L0–L3。
 */

import {
  errorDetails,
  failure,
  operationErrorMessage,
  serviceErrorCode,
} from './operation-result.js';
import { EVIDENCE_REF_KINDS } from './device-model.js';

/** 内部动作名。公开动作名仍只来自 `host/protocol.js`（G4）。 */
export const INTERNAL_ACTION_NAMES = Object.freeze({
  DEVICES: Object.freeze(['devices.list', 'devices.state']),
  RUNS: Object.freeze(['runs.create', 'runs.evidence']),
});

/** 扁平顺序表。 */
export const INTERNAL_ACTION_LIST = Object.freeze(Object.values(INTERNAL_ACTION_NAMES).flat());

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const nonEmptyString = (value, label) => (
  typeof value === 'string' && value.trim() !== '' ? null : `${label} 必须是非空字符串`
);

const optionalString = (value, label) => (
  value === undefined || value === null || (typeof value === 'string' && value.trim() !== '')
    ? null
    : `${label} 必须是非空字符串`
);

const optionalNonNegativeInteger = (value, label) => (
  value === undefined || value === null || (Number.isInteger(value) && value >= 0)
    ? null
    : `${label} 必须是非负整数`
);

function deviceRefsProblem(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0) return 'deviceRefs 必须是非空数组';
  if (value.length > 64) return 'deviceRefs 最多 64 个';
  const seen = new Set();
  for (const item of value) {
    const problem = nonEmptyString(item, 'deviceRefs[]');
    if (problem !== null) return problem;
    if (seen.has(item)) return 'deviceRefs 不能重复';
    seen.add(item);
  }
  return null;
}

function evidenceRefProblem(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return 'evidenceRefs 必须是数组';
  for (const ref of value) {
    if (!isPlainObject(ref)) return 'evidenceRefs[] 必须是对象';
    if (!EVIDENCE_REF_KINDS.includes(ref.kind)) return `evidenceRefs[].kind 必须是 ${EVIDENCE_REF_KINDS.join(' / ')} 之一`;
    const sessionProblem = nonEmptyString(ref.sessionId, 'evidenceRefs[].sessionId');
    if (sessionProblem !== null) return sessionProblem;
    const offset = ref.kind === 'log' ? ref.offsetBytes : ref.byteOffset;
    const offsetProblem = optionalNonNegativeInteger(offset, `evidenceRefs[].${ref.kind === 'log' ? 'offsetBytes' : 'byteOffset'}`);
    if (offsetProblem !== null) return offsetProblem;
  }
  return null;
}

const P_DEVICES_LIST = Object.freeze({});

const P_DEVICES_STATE = Object.freeze({
  deviceId: (p) => nonEmptyString(p?.deviceId, 'deviceId'),
});

const P_RUNS_CREATE = Object.freeze({
  deviceId: (p) => optionalString(p?.deviceId, 'deviceId'),
  deviceRefs: (p) => deviceRefsProblem(p?.deviceRefs),
  sessionId: (p) => optionalString(p?.sessionId, 'sessionId'),
  bootEpoch: (p) => optionalNonNegativeInteger(p?.bootEpoch, 'bootEpoch'),
  startedAt: (p) => optionalNonNegativeInteger(p?.startedAt, 'startedAt'),
  evidenceRefs: (p) => evidenceRefProblem(p?.evidenceRefs),
});

const P_RUNS_EVIDENCE = Object.freeze({
  runId: (p) => nonEmptyString(p?.runId, 'runId'),
});

/** 内部动作的冻结参数表（与公开的 `ACTION_PARAMS` 分开，互不冒充）。 */
export const INTERNAL_ACTION_PARAMS = Object.freeze({
  [INTERNAL_ACTION_NAMES.DEVICES[0]]: P_DEVICES_LIST,
  [INTERNAL_ACTION_NAMES.DEVICES[1]]: P_DEVICES_STATE,
  [INTERNAL_ACTION_NAMES.RUNS[0]]: P_RUNS_CREATE,
  [INTERNAL_ACTION_NAMES.RUNS[1]]: P_RUNS_EVIDENCE,
});

/** 服务错误 → 失败信封：保留 Host 域码，其余兜成 fallback。 */
function internalFailure(error, fallback) {
  return failure(
    serviceErrorCode(error, fallback),
    operationErrorMessage(error),
    { details: errorDetails(error) },
  );
}

function deviceServiceOf(ctx) {
  const service = ctx.services.devices;
  if (service === null || typeof service !== 'object' || typeof service.listDevices !== 'function') {
    return null;
  }
  return service;
}

/**
 * 取当前作用域内的串口会话投影，作为 serial 端点的关联线索。
 * 会话服务不可用时返回空数组：设备观察不因为会话层缺位而失败。
 */
function sessionsOf(ctx) {
  const sessions = ctx.services.sessions;
  // 会话服务缺席时返回 undefined（不是空数组）：不能把"没拿到名单"当成"会话全关了"。
  if (sessions === null || typeof sessions?.listSessions !== 'function') return undefined;
  try {
    const listed = sessions.listSessions({ scope: ctx.scope });
    return Array.isArray(listed) ? listed : undefined;
  } catch {
    return undefined;
  }
}

/** 审计行里的 `client`：与 `host/actions.js` 同一张字段表（kind 取验证后身份）。 */
function auditClientOf(ctx) {
  const display = ctx.client !== null && typeof ctx.client === 'object' ? ctx.client : {};
  return {
    kind: ctx.identity.kind,
    pid: Number.isInteger(display.pid) ? display.pid : process.pid,
    ...typeof display.name === 'string' && display.name.trim() !== '' ? { name: display.name.trim() } : {},
  };
}

/** `devices.list`：设备/绑定/端点/六轴 + 未绑定端点（候选与历史都可浏览）。 */
function runDevicesList(ctx) {
  const service = deviceServiceOf(ctx);
  if (service === null) return failure('device/service-unavailable', '设备模型服务不可用');
  try {
    return { ok: true, value: service.listDevices({ scope: ctx.scope, sessions: sessionsOf(ctx), now: ctx.now() }) };
  } catch (error) {
    return internalFailure(error, 'device/query-failed');
  }
}

/** `devices.state`：单设备状态 + 控制判据。 */
function runDevicesState(ctx) {
  const service = deviceServiceOf(ctx);
  if (service === null) return failure('device/service-unavailable', '设备模型服务不可用');
  try {
    return {
      ok: true,
      value: service.deviceState({
        scope: ctx.scope,
        deviceId: ctx.params.deviceId,
        sessions: sessionsOf(ctx),
        now: ctx.now(),
      }),
    };
  } catch (error) {
    return internalFailure(error, 'device/query-failed');
  }
}

/**
 * `runs.create`：建运行记录并落审计。
 *
 * 候选绑定也能建 Run（浏览/证据先行）；依赖确定身份的控制由调用方在使用
 * `DeviceService.requireControl()` 的入口上单独拒绝。
 */
async function runRunsCreate(ctx) {
  const service = deviceServiceOf(ctx);
  if (service === null || typeof service.createRun !== 'function') {
    return failure('device/service-unavailable', '设备模型服务不可用');
  }
  let run;
  try {
    run = service.createRun({
      scope: ctx.scope,
      deviceRefs: ctx.params.deviceRefs,
      deviceId: ctx.params.deviceId,
      sessionId: ctx.params.sessionId,
      bootEpoch: ctx.params.bootEpoch,
      evidenceRefs: ctx.params.evidenceRefs,
      startedAt: ctx.params.startedAt,
      now: ctx.now(),
    });
  } catch (error) {
    return internalFailure(error, 'device/run-create-failed');
  }
  const audit = ctx.services.audit;
  if (audit !== null && typeof audit?.recordBestEffort === 'function') {
    await audit.recordBestEffort({
      client: auditClientOf(ctx),
      sessionId: run.runId,
      sessionType: 'device',
      ...typeof ctx.scope?.projectKey === 'string' && ctx.scope.projectKey !== '' ? { project: ctx.scope.projectKey } : {},
      action: INTERNAL_ACTION_NAMES.RUNS[0],
      outcome: 'succeeded',
      code: null,
      details: { runId: run.runId, deviceId: run.deviceRefs[0] },
    });
  }
  return { ok: true, value: { run } };
}

/** `runs.evidence`：运行记录 + 证据引用。 */
function runRunsEvidence(ctx) {
  const service = deviceServiceOf(ctx);
  if (service === null || typeof service.runsEvidence !== 'function') {
    return failure('device/service-unavailable', '设备模型服务不可用');
  }
  try {
    return { ok: true, value: service.runsEvidence({ scope: ctx.scope, runId: ctx.params.runId }) };
  } catch (error) {
    return internalFailure(error, 'device/run-read-failed');
  }
}

/** 内部动作登记行；`host/actions.js` 只按这张表注册内部入口。 */
export const INTERNAL_ROWS = Object.freeze([
  Object.freeze({ action: INTERNAL_ACTION_NAMES.DEVICES[0], P: P_DEVICES_LIST, needsObject: true, run: runDevicesList }),
  Object.freeze({ action: INTERNAL_ACTION_NAMES.DEVICES[1], P: P_DEVICES_STATE, needsObject: true, run: runDevicesState }),
  Object.freeze({ action: INTERNAL_ACTION_NAMES.RUNS[0], P: P_RUNS_CREATE, needsObject: true, run: runRunsCreate }),
  Object.freeze({ action: INTERNAL_ACTION_NAMES.RUNS[1], P: P_RUNS_EVIDENCE, needsObject: true, run: runRunsEvidence }),
]);
