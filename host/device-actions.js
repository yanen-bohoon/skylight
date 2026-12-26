/**
 * 批次 1A：设备/运行动作的处理器与内部动作行；阶段 4 起 `devices.*` 只对壳开放。
 *
 * 这些名字**不在** `host/protocol.js` 的 41 个冻结动作里，也**不对应任何 MCP 工具**：
 * 上位 §6 要求新能力先映射到 Host 内部语义，再决定 MCP 是否增加入口。
 *
 * 阶段 4（item 104）入口划分：
 *
 * - `devices.list` / `devices.state`：在 `host/drivers/device-projection.js` 里用 F7
 *   能力声明注册为 **`entries: ['shell']`**，`requires: { humanTerminalInput: true }`；
 *   只有 root token + 已验证的 `shell` 身份能经 `/rpc` 的壳专用分派口读到。MCP 面没有
 *   这两个工具，CLI（项目令牌或 root+cli）会被统一拒成 `host/unauthorized`。
 * - `runs.create` / `runs.evidence`：仍是 Host 内部动作，只经
 *   `createActionDispatcher().dispatchInternal()` 调用（运行记录/证据引用先行）。
 *
 * 两条路都复用现有动作层的参数校验、令牌作用域、失败信封与取消链；本模块不另建
 * 展示面，也不 import 任何 UI 模块。
 *
 * 读操作审计：`devices.list` / `devices.state` 每次实际读取落一条主机级审计
 * （谁 / 项目 / 设备 / 时间）。壳侧约 2s 的轮询会在 30s 窗口内合并成一条——
 * 审计环只有 2000 条，不能让人只是开着窗口就把别的动作挤出历史。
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
import {
  EVIDENCE_REF_KINDS,
  EMPTY_SHA256,
  createChannelEvidenceRef,
  defaultChannelIdOf,
} from './devsession-contract.js';
import { DEVICE_READ_ACTION_NAMES } from './device-read-actions.js';

/** 内部动作名。公开动作名仍只来自 `host/protocol.js`（G4）。 */
export const INTERNAL_ACTION_NAMES = Object.freeze({
  // 与 F7 能力声明 / 渲染层共读同一份名字（L0 `host/device-read-actions.js`）。
  DEVICES: Object.freeze([DEVICE_READ_ACTION_NAMES.LIST, DEVICE_READ_ACTION_NAMES.STATE]),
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

/** evidenceRefs 参数与时间线/模型共用 RFC §3.5 唯一校验（log/raw 单形状）。 */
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
  devSessionId: (p) => optionalString(p?.devSessionId, 'devSessionId'),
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

/**
 * 同一（审计日志实例, 身份, 作用域, 动作, 设备）的读审计合并窗口。
 *
 * 设备投影约 2s 轮询一次；每次都落一行会让 2000 条的主机审计环在半小时内只剩设备读。
 * 窗口内的重复读仍然真实发生、返回值不变，只是不再重复写同一行审计。
 */
export const DEVICE_READ_AUDIT_INTERVAL_MS = 30_000;

const readAuditWindows = new WeakMap();

function readAuditDue(audit, key, now) {
  if (audit === null || typeof audit !== 'object') return false;
  let windows = readAuditWindows.get(audit);
  if (windows === undefined) {
    windows = new Map();
    readAuditWindows.set(audit, windows);
  }
  const previous = windows.get(key);
  if (previous !== undefined && Number.isInteger(now) && now - previous < DEVICE_READ_AUDIT_INTERVAL_MS) {
    return false;
  }
  windows.set(key, Number.isInteger(now) ? now : Date.now());
  return true;
}

/**
 * 一次设备读的审计（谁 / 项目 / 设备 / 时间）。
 *
 * `sessionId` 字段沿用批次 1A 的约定：设备/运行行没有串口或 SSH 会话，`sessionId`
 * 承载 deviceId（`devices.list` 没有单一设备时用固定的 `devices`）。`details` 走
 * `host-audit.js` 的内部动作白名单（deviceId/binding）。
 */
async function recordDeviceReadAudit(ctx, { action, outcome, code = null, deviceId = null, binding = null, project = null }) {
  const audit = ctx.services.audit;
  if (audit === null || typeof audit?.recordBestEffort !== 'function') return;
  const identity = ctx.identity !== null && typeof ctx.identity === 'object' ? ctx.identity : {};
  const scope = ctx.scope !== null && typeof ctx.scope === 'object' ? ctx.scope : {};
  const key = [
    identity.kind ?? '',
    scope.level ?? '',
    scope.level === 'project' ? (scope.projectKey ?? '') : '',
    action,
    deviceId ?? '',
  ].join('\u0000');
  if (!readAuditDue(audit, key, ctx.now())) return;
  await audit.recordBestEffort({
    client: auditClientOf(ctx),
    sessionId: typeof deviceId === 'string' && deviceId !== '' ? deviceId : 'devices',
    sessionType: 'device',
    ...typeof project === 'string' && project !== '' ? { project } : {},
    action,
    outcome,
    code,
    details: {
      ...typeof deviceId === 'string' && deviceId !== '' ? { deviceId } : {},
      ...typeof binding === 'string' && binding !== '' ? { binding } : {},
    },
  });
}

/** `devices.list`：设备/绑定/端点/六轴 + 未绑定端点（候选与历史都可浏览）。 */
async function runDevicesList(ctx) {
  const service = deviceServiceOf(ctx);
  if (service === null) return failure('device/service-unavailable', '设备模型服务不可用');
  let value;
  try {
    value = service.listDevices({ scope: ctx.scope, sessions: sessionsOf(ctx), now: ctx.now() });
  } catch (error) {
    const result = internalFailure(error, 'device/query-failed');
    await recordDeviceReadAudit(ctx, {
      action: DEVICE_READ_ACTION_NAMES.LIST,
      outcome: 'failed',
      code: result.error.code,
      project: ctx.scope?.level === 'project' ? ctx.scope.projectKey : null,
    });
    return result;
  }
  // 全局作用域下没有单一项目：只有一个设备时才用它的项目键，多个项目不猜。
  const project = ctx.scope?.level === 'project'
    ? ctx.scope.projectKey
    : (value.devices.length === 1 ? value.devices[0].projectKey : null);
  await recordDeviceReadAudit(ctx, {
    action: DEVICE_READ_ACTION_NAMES.LIST,
    outcome: 'succeeded',
    project,
  });
  return { ok: true, value };
}

/** `devices.state`：单设备状态 + 控制判据。 */
async function runDevicesState(ctx) {
  const service = deviceServiceOf(ctx);
  if (service === null) return failure('device/service-unavailable', '设备模型服务不可用');
  let value;
  try {
    value = service.deviceState({
      scope: ctx.scope,
      deviceId: ctx.params.deviceId,
      sessions: sessionsOf(ctx),
      now: ctx.now(),
    });
  } catch (error) {
    const result = internalFailure(error, 'device/query-failed');
    await recordDeviceReadAudit(ctx, {
      action: DEVICE_READ_ACTION_NAMES.STATE,
      outcome: 'failed',
      code: result.error.code,
      deviceId: typeof ctx.params?.deviceId === 'string' ? ctx.params.deviceId : null,
    });
    return result;
  }
  await recordDeviceReadAudit(ctx, {
    action: DEVICE_READ_ACTION_NAMES.STATE,
    outcome: 'succeeded',
    deviceId: value.deviceId,
    binding: value.binding,
    project: value.projectKey,
  });
  return { ok: true, value };
}

/* ─────────────────── 壳投影：最近设备反馈 + raw 字节游标 ─────────────────── */

/** 设备输出摘要的文本上限：完整原文仍在会话日志/归档里，摘要不做第二份存储。 */
export const DEVICE_FEEDBACK_MAX_CHARS = 512;

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** 一行摘要：去 ANSI/控制字符、压成单行、截断；只用于显示，不改原文。 */
export function feedbackTextOf(text) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  const oneLine = raw
    .replace(ANSI_ESCAPE, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine.length <= DEVICE_FEEDBACK_MAX_CHARS
    ? oneLine
    : `${oneLine.slice(0, DEVICE_FEEDBACK_MAX_CHARS)}…`;
}

/**
 * 这条缓冲行是不是设备 RX。
 *
 * 串口会话的 TX/flash 行由 Host 显式标 `source`，事件行带 `kind:'event'`；RX 行没有
 * 来源标记。因此只有**无来源标记且不是事件/TX** 的行才算设备输出，并如实标
 * `source:'unknown'`（会话来源未标注），不把它说成已验证的设备事实。
 */
function deviceFeedbackOf(line) {
  if (line === null || typeof line !== 'object') return null;
  const source = typeof line.source === 'string' ? line.source : '';
  if (source === 'flash' || source === 'agent' || source === 'human') return null;
  if (line.direction === 'tx') return null;
  if (line.kind === 'event' || line.event !== undefined) return null;
  const text = feedbackTextOf(line.text);
  if (text === '') return null;
  return {
    text,
    hostTime: Number.isFinite(line.hostTime) ? line.hostTime : null,
    source: source === 'device' || line.kind === 'rx' || line.direction === 'rx' ? 'device' : 'unknown',
  };
}

/** 端点 ↔ 打开中的串口会话：只按 Host 已有的 locator/端口线索关联，不按名字猜。 */
function serialSessionsOf(ctx, endpoints) {
  const service = ctx.services.sessions;
  if (service === null || typeof service?.getSession !== 'function') return [];
  const listed = sessionsOf(ctx) ?? [];
  // 线索 → 项目：同一个 COM 路径可能出现在另一个项目里，不能让 A 项目的会话输出
  // 挂到 B 项目的设备上（壳是 global 令牌，读得到全部，但关联必须逐项目）。
  const keys = new Map();
  for (const endpoint of Array.isArray(endpoints) ? endpoints : []) {
    if (endpoint === null || typeof endpoint !== 'object' || endpoint.kind !== 'serial') continue;
    const projectKey = typeof endpoint.projectKey === 'string' ? endpoint.projectKey : '';
    if (typeof endpoint.locator === 'string' && endpoint.locator !== '') keys.set(endpoint.locator, projectKey);
    for (const clue of Array.isArray(endpoint.bindingEvidence) ? endpoint.bindingEvidence : []) {
      if (typeof clue?.value === 'string' && clue.value !== '') keys.set(clue.value, projectKey);
    }
  }
  if (keys.size === 0) return [];
  const matched = [];
  for (const projection of listed) {
    if (projection === null || typeof projection !== 'object') continue;
    if (projection.sessionType !== undefined && projection.sessionType !== 'serial') continue;
    const path = typeof projection.path === 'string' ? projection.path : '';
    const stableId = typeof projection.stableId === 'string' ? projection.stableId : '';
    const projectKey = typeof projection.project === 'string'
      ? projection.project
      : (typeof projection.projectKey === 'string' ? projection.projectKey : '');
    const belongs = (key) => key !== '' && keys.has(key) && (keys.get(key) === '' || keys.get(key) === projectKey);
    if (!belongs(path) && !belongs(stableId)) continue;
    let session = null;
    try {
      session = service.getSession(projection.id, { scope: ctx.scope });
    } catch {
      session = null;
    }
    if (session !== null && typeof session === 'object') matched.push({ projection, session });
  }
  return matched;
}

/** 有界操作列表上限：与 Host 服务 `operationsFor` 的内部上限同口径（多取不放大）。 */
const SHELL_DEBUG_OPERATION_LIMIT = 16;

function debugExcerptOf(value) {
  // Host 服务已把摘要构造为 JSON 安全、深冻结的普通对象；这里只做顶层校验与冻结，
  // 不把服务内部引用直接交给窗口层，也不在窗口读取路径上补读/调用调试动作。
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.freeze({ ...value })
    : null;
}

/**
 * 窗口只读调试操作小列表（N1）：只读 `debugTools.operationsFor` 的内存副本。
 * 老 Host 没有这个方法时返回 null，窗口按原 feedback 单条路径工作。
 */
function debugOperationsOf(debug, { projectKey, deviceId, now }) {
  if (debug === null || debug === undefined || typeof debug.operationsFor !== 'function') return null;
  try {
    const listed = debug.operationsFor({ projectKey, deviceId, now, limit: SHELL_DEBUG_OPERATION_LIMIT });
    if (listed === null || typeof listed !== 'object') return null;
    const operations = Array.isArray(listed.operations) ? listed.operations : [];
    return Object.freeze({
      operations: Object.freeze(operations
        .slice(0, SHELL_DEBUG_OPERATION_LIMIT)
        .filter((operation) => operation !== null && typeof operation === 'object')
        .map((operation) => Object.freeze({ ...operation }))),
      truncated: listed.truncated === true,
      limit: Number.isInteger(listed.limit) ? listed.limit : SHELL_DEBUG_OPERATION_LIMIT,
      // P2：保留 Host 的原总数与省略条数；窗口据此显示「最近 N 次 / 共 M 次」，
      // 不再把截断后的列表当成全集。
      total: Number.isInteger(listed.total) ? listed.total : null,
      omitted: Number.isInteger(listed.omitted) ? listed.omitted : null,
    });
  } catch {
    return null;
  }
}

/**
 * 壳侧 `devices.state` 的附加小投影：最近一条设备输出 + 该会话最新的 raw 字节游标。
 *
 * 只读会话内存里的环形缓冲与本会话的 raw 计数，不读完整日志、不读 raw 内容、不写文件。
 * 没有匹配的会话 / 没有设备输出时返回 `null`——UI 如实显示「尚未观测到设备输出」，
 * 不生成第二条真相。
 */
export function recentProjectionOf(ctx, view) {
  // 五工具调试服务把最近一条 operation id/动作/阶段/进度压成一行 feedback，复用既有
  // `recent.feedback` 字段与窗口摘要；不是第二套日志/新 DOM。窗口只消费已有证据，
  // 不发起/控制/重试调试；旧 D1/D4 壳入口的 feedback 已随 v1.3 清理删除。
  const debug = ctx?.services?.debugTools;
  if (debug !== null && debug !== undefined && typeof debug.feedbackFor === 'function') {
    try {
      const feedback = debug.feedbackFor({
        projectKey: view?.projectKey,
        deviceId: view?.deviceId,
        now: typeof ctx.now === 'function' ? ctx.now() : Date.now(),
      });
      if (feedback !== null && typeof feedback === 'object' && typeof feedback.text === 'string' && feedback.text !== '') {
        const observedAt = Number.isFinite(feedback.observedAt)
          ? feedback.observedAt
          : (Number.isFinite(feedback.hostTime) ? feedback.hostTime : null);
        const evidenceRef = feedback.evidenceRef !== null && typeof feedback.evidenceRef === 'object'
          ? Object.freeze({ ...feedback.evidenceRef })
          : null;
        const result = feedback.result !== null && typeof feedback.result === 'object'
          ? Object.freeze({ ...feedback.result, evidenceRef: feedback.result.evidenceRef ?? evidenceRef })
          : null;
        const now = typeof ctx.now === 'function' ? ctx.now() : Date.now();
        const debugOperations = debugOperationsOf(debug, {
          projectKey: view?.projectKey,
          deviceId: view?.deviceId,
          now,
        });
        return Object.freeze({
          feedback: Object.freeze({
            text: feedbackTextOf(feedback.text),
            hostTime: observedAt,
            observedAt,
            source: 'debug',
            sessionId: typeof feedback.sessionId === 'string' ? feedback.sessionId : null,
            operationKey: typeof feedback.operationKey === 'string' ? feedback.operationKey : null,
            operationId: typeof feedback.operationId === 'string' ? feedback.operationId : null,
            action: typeof feedback.action === 'string' ? feedback.action : null,
            phase: typeof feedback.phase === 'string' ? feedback.phase : null,
            coreState: typeof feedback.coreState === 'string' ? feedback.coreState : null,
            restore: typeof feedback.restore === 'string' ? feedback.restore : null,
            snapshotId: typeof feedback.snapshotId === 'string' ? feedback.snapshotId : null,
            snapshotState: typeof feedback.snapshotState === 'string' ? feedback.snapshotState : null,
            snapshotExpiresAt: Number.isFinite(feedback.snapshotExpiresAt) ? feedback.snapshotExpiresAt : null,
            expired: feedback.expired === true,
            expiredReason: typeof feedback.expiredReason === 'string' ? feedback.expiredReason : null,
            stale: feedback.stale === true,
            staleReason: typeof feedback.staleReason === 'string' ? feedback.staleReason : null,
            captureStatus: typeof feedback.captureStatus === 'string' ? feedback.captureStatus : null,
            before: typeof feedback.before === 'string' ? feedback.before : null,
            after: typeof feedback.after === 'string' ? feedback.after : null,
            stopId: typeof feedback.stopId === 'string' ? feedback.stopId : null,
            error: typeof feedback.error === 'string' ? feedback.error : null,
            warning: typeof feedback.warning === 'string' ? feedback.warning : null,
            evidenceRef,
            result,
            // v1.3 B1：只读现场正文摘要（Host 已有快照）；无摘要时保持 null，窗口不编值。
            snapshotExcerpt: debugExcerptOf(feedback.snapshotExcerpt),
            experimentExcerpt: debugExcerptOf(feedback.experimentExcerpt),
            simulated: false,
            step: Number.isInteger(feedback.step) ? feedback.step : null,
            steps: Number.isInteger(feedback.steps) ? feedback.steps : null,
          }),
          evidenceRef,
          debugOperations,
          capturedAt: observedAt ?? now,
        });
      }
    } catch {
      // 调试反馈失败时继续走既有串口反馈路径，不阻断设备摘要。
    }
  }
  const matched = serialSessionsOf(ctx, view?.endpoints);
  let best = null;
  for (const { projection, session } of matched) {
    const snapshot = typeof session.getSnapshot === 'function' ? session.getSnapshot() : null;
    const lines = Array.isArray(snapshot?.lines) ? snapshot.lines : [];
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const feedback = deviceFeedbackOf(lines[index]);
      if (feedback === null) continue;
      if (best === null || (feedback.hostTime ?? 0) > (best.feedback.hostTime ?? 0)) {
        best = { feedback, projection, session };
      }
      break;
    }
  }
  if (best === null) return null;
  let evidenceRef = null;
  try {
    const raw = typeof best.session.getRawStatus === 'function' ? best.session.getRawStatus() : null;
    const sessionId = typeof best.projection.id === 'string' && best.projection.id !== ''
      ? best.projection.id
      : null;
    const rawLogicalOffset = Number.isInteger(raw?.streamBytes) && raw.streamBytes >= 0
      ? raw.streamBytes
      : (Number.isInteger(raw?.persistedBytes) && raw.persistedBytes >= 0 ? raw.persistedBytes : null);
    if (raw?.available === true && sessionId !== null && rawLogicalOffset !== null) {
      const source = best.projection.sessionType === 'ssh' ? 'ssh' : 'serial';
      const fallbackChannelId = typeof best.projection.channelId === 'string' && best.projection.channelId !== ''
        ? best.projection.channelId
        : defaultChannelIdOf(sessionId, source);
      let descriptor = null;
      if (typeof ctx.services?.sessions?.channelDescriptor === 'function') {
        try {
          descriptor = ctx.services.sessions.channelDescriptor({
            devSessionId: sessionId,
            channelId: fallbackChannelId,
            scope: ctx.scope,
          });
        } catch {
          descriptor = null;
        }
      }
      evidenceRef = createChannelEvidenceRef({
        kind: 'raw',
        sessionId,
        source,
        projectKey: typeof best.projection.project === 'string' ? best.projection.project : '',
        channelId: fallbackChannelId,
        generation: Number.isInteger(descriptor?.generation)
          ? descriptor.generation
          : (Number.isInteger(best.projection.generation) ? best.projection.generation : 0),
        ...typeof descriptor?.archiveId === 'string' && descriptor.archiveId !== ''
          ? { archiveId: descriptor.archiveId }
          : {},
        // evidenceRef raw.byteOffset 是**逻辑 RX 流偏移**（与 resolveEvidenceRef 同坐标系）：
        // 截断/缺口时 streamBytes > persistedBytes，不能用文件偏移冒充；零长度末尾锚点。
        byteOffset: rawLogicalOffset,
        length: 0,
        sha256: EMPTY_SHA256,
        at: ctx.now(),
      });
    }
  } catch {
    evidenceRef = null;
  }
  return Object.freeze({
    feedback: Object.freeze({ ...best.feedback, sessionId: best.projection.id }),
    evidenceRef,
    capturedAt: ctx.now(),
  });
}

/**
 * 壳专用的 `devices.state` 处理器：在 1A 的基础投影上追加 `recent`（可空）。
 *
 * `recent` 只是**附加的小投影**，基础字段与 `dispatchInternal()` 的返回逐字相同；
 * 它不改变设备模型/证据格式，也不进入 MCP/CLI。
 */
async function runDevicesStateForShell(ctx) {
  const base = await runDevicesState(ctx);
  if (base.ok !== true) return base;
  let recent = null;
  try {
    recent = recentProjectionOf(ctx, base.value);
  } catch {
    recent = null;
  }
  return { ok: true, value: Object.freeze({ ...base.value, recent }) };
}

/** 能力声明用的处理函数（`host/drivers/device-projection.js` 只登记，不复制实现）。 */
export const DEVICE_SHELL_HANDLERS = Object.freeze({
  list: runDevicesList,
  state: runDevicesStateForShell,
});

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
      sessionId: ctx.params.devSessionId,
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

/**
 * `runs.evidence`：运行记录 + 证据引用；归档可用时只读解析每条 `evidenceRef` 指向的区间
 *（RFC §3.2：回放/读取接口不得补写索引或时间线）。
 */
async function runRunsEvidence(ctx) {
  const service = deviceServiceOf(ctx);
  if (service === null || typeof service.runsEvidence !== 'function') {
    return failure('device/service-unavailable', '设备模型服务不可用');
  }
  try {
    const value = service.runsEvidence({ scope: ctx.scope, runId: ctx.params.runId });
    const archive = ctx.services.logs?.archive;
    const projectKey = value?.run?.projectKey ?? null;
    if (archive !== null && typeof archive?.resolveEvidenceRef === 'function'
      && typeof projectKey === 'string' && projectKey !== '') {
      const resolved = [];
      for (const evidenceRef of value.evidenceRefs ?? []) {
        try {
          const result = await archive.resolveEvidenceRef({ projectKey, evidenceRef });
          resolved.push({
            evidenceRef,
            resolved: result != null,
            ...result == null ? {} : {
              kind: result.kind,
              offset: result.kind === 'log' ? result.evidenceRef.offsetBytes : result.evidenceRef.byteOffset,
              length: evidenceRef.length,
              digestVerified: result.digestVerified === true,
              eof: result.eof === true,
            },
          });
        } catch (error) {
          resolved.push({
            evidenceRef,
            resolved: false,
            error: serviceErrorCode(error, 'logs/evidence-not-found'),
          });
        }
      }
      return { ok: true, value: { ...value, resolved } };
    }
    return { ok: true, value: value };
  } catch (error) {
    return internalFailure(error, 'device/run-read-failed');
  }
}

/**
 * Host 内部动作登记行；`host/actions.js` 只按这张表注册 `dispatchInternal()` 入口。
 *
 * 阶段 4 起 `devices.*` **不在这里**：它们改由 F7 能力声明注册为壳专用能力
 * （`host/drivers/device-projection.js`），只能经 `/rpc` 的壳专用分派口执行；
 * `dispatchInternal('devices.list')` 与公开 `dispatch()` 一样回 `host/internal`。
 */
export const INTERNAL_ROWS = Object.freeze([
  Object.freeze({ action: INTERNAL_ACTION_NAMES.RUNS[0], P: P_RUNS_CREATE, needsObject: true, run: runRunsCreate }),
  Object.freeze({ action: INTERNAL_ACTION_NAMES.RUNS[1], P: P_RUNS_EVIDENCE, needsObject: true, run: runRunsEvidence }),
]);
