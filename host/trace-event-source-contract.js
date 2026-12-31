/**
 * Trace 事件源接口契约（L1，纯校验/归一，不创建订阅、不预造 RTT 控制面）。
 *
 * Trace 层当前唯一真实来源是既有 `serial_event`（debug-event-source.js）。这里先把
 * 事件源接口需要稳定提供的四项事实抽出来：
 * - 字节：`bytes`（事件文本/原始数据的 UTF-8 字节数；不改变既有 debug_trace 输出字段）；
 * - 序号：`seq`（由 trace 环形缓冲分配的正整数，单调递增）；
 * - 时间：`hostTime`（毫秒主机时间）与 `hostMonotonic`/`clock`（时钟域如实标注）；
 * - 断流状态：`sourceLost`（与 `onSourceLost` 通知一致的布尔状态）。
 *
 * 现有 `createSerialEventSource` / `serialTraceEventOf` 的输出形状保持不变；本模块
 * 提供可复用的接口校验与结构化失败（transport-lost / timeout 等）。RTT/SWO 控制面
 * 不在本阶段范围内。
 */

import { failure } from './operation-result.js';

export const TRACE_EVENT_SOURCE_IDS = Object.freeze(['serial_event']);
export const TRACE_EVENT_SOURCE_METHODS = Object.freeze(['close']);
export const TRACE_TIME_CLOCKS = Object.freeze(['host-monotonic', 'host-observed']);
export const TRACE_EVENT_SOURCE_INTERFACE = Object.freeze({
  id: 'serial_event',
  methods: TRACE_EVENT_SOURCE_METHODS,
  eventFields: Object.freeze(['bytes', 'seq', 'hostTime', 'hostMonotonic', 'clock', 'sourceLost']),
  lossNotification: 'onSourceLost',
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const encoder = new TextEncoder();

function traceFailure(code, reason, message, details = {}) {
  const body = failure(code, message, { details: { ...details, reason } });
  return {
    ...body,
    error: { ...body.error, reason },
    reason,
  };
}

/** 管线/传输丢失的统一结构化失败。 */
export function traceSourceLostFailure({ state = null, streamRef = null } = {}) {
  return traceFailure('session/disconnected', 'transport-lost',
    `trace event source lost${state === null ? '' : ` (${state})`}`, {
      state,
      streamRef,
    });
}

/** 订阅/事件等待超时的统一结构化失败。 */
export function traceTimeoutFailure({ timeoutMs = null, stage = null, streamRef = null } = {}) {
  return traceFailure('session/aborted', 'timeout',
    `trace event source timed out${timeoutMs === null ? '' : ` after ${timeoutMs}ms`}`, {
      timeoutMs,
      stage,
      streamRef,
      timeout: true,
      retryable: true,
    });
}

function bytesOf(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return encoder.encode(value).length;
  return null;
}

/** 现有 debug-event-source 返回的形状是否满足事件源接口。 */
export function traceEventSourceProblem(source) {
  if (!isPlainObject(source)) return 'trace event source must be an object';
  if (textOf(source.streamRef) === null) return 'trace event source requires streamRef';
  if (typeof source.close !== 'function') return 'trace event source.close must be a function';
  if (source.id !== undefined && !TRACE_EVENT_SOURCE_IDS.includes(source.id)) {
    return `unsupported trace event source ${String(source.id)}`;
  }
  return null;
}

export function assertTraceEventSource(source) {
  const problem = traceEventSourceProblem(source);
  if (problem !== null) {
    const error = new TypeError(problem);
    error.code = 'device/unsupported';
    error.reason = 'trace-source-invalid';
    error.details = { reason: 'trace-source-invalid' };
    throw error;
  }
  return source;
}

/**
 * 把一条事件源事件归一成接口事件（不改写调用方对象）。`seq` 可由环形缓冲传入，
 * 缺省读取事件自身 `seq`；`bytes` 可从文本或原始字节推导。
 */
export function normalizeTraceSourceEvent(event, { seq = null, sourceLost = null } = {}) {
  if (!isPlainObject(event)) {
    return traceFailure('session/validation-failed', 'invalid-event',
      'trace event must be an object');
  }
  const normalizedSeq = seq ?? event.seq ?? null;
  if (!Number.isInteger(normalizedSeq) || normalizedSeq <= 0) {
    return traceFailure('session/validation-failed', 'trace-seq-invalid',
      'trace event requires a positive integer seq', { seq: normalizedSeq });
  }
  if (!Number.isFinite(event.hostTime)) {
    return traceFailure('session/validation-failed', 'trace-time-invalid',
      'trace event requires a finite hostTime', { hostTime: event.hostTime ?? null });
  }
  const clock = typeof event.clock === 'string' ? event.clock : null;
  if (clock !== null && !TRACE_TIME_CLOCKS.includes(clock)) {
    return traceFailure('session/validation-failed', 'trace-clock-invalid',
      `unsupported trace clock ${clock}`, { clock });
  }
  const bytes = bytesOf(event.bytes ?? event.text ?? null);
  if (bytes === null) {
    return traceFailure('session/validation-failed', 'trace-bytes-invalid',
      'trace event requires bytes (non-negative integer) or text');
  }
  const rawHostMonotonic = event.hostMonotonic ?? null;
  const hostMonotonic = rawHostMonotonic === null
    ? null
    : (Number.isFinite(rawHostMonotonic) ? rawHostMonotonic : null);
  const lostFlag = sourceLost ?? event.sourceLost;
  if (lostFlag !== undefined && lostFlag !== null && typeof lostFlag !== 'boolean') {
    return traceFailure('session/validation-failed', 'trace-loss-state-invalid',
      'trace sourceLost must be a boolean when provided', { sourceLost: lostFlag });
  }
  return {
    ok: true,
    value: Object.freeze({
      source: textOf(event.source) ?? 'serial_event',
      streamRef: textOf(event.streamRef) ?? null,
      generation: Number.isInteger(event.generation) ? event.generation : null,
      runId: typeof event.runId === 'string' ? event.runId : null,
      evidenceRef: typeof event.evidenceRef === 'string' ? event.evidenceRef : null,
      seq: normalizedSeq,
      bytes,
      text: typeof event.text === 'string' ? event.text : null,
      hostTime: event.hostTime,
      hostMonotonic,
      clock: clock ?? (hostMonotonic !== null ? 'host-monotonic' : 'host-observed'),
      deviceTime: event.deviceTime ?? null,
      sourceLost: lostFlag === true,
    }),
  };
}

/** 现有 trace 事件（尚未分配 seq 或已分配）→ 接口事件视图。 */
export function traceEventEnvelopeOf(event, options = {}) {
  return normalizeTraceSourceEvent(event, options);
}
