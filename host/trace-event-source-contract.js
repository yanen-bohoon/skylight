/**
 * Trace 事件源生产契约（L1，只描述现有 serial_event 事件的真实形状与生产行为）。
 *
 * 现有 serial_event 事件不携带 bytes/seq 字段：时钟/文本由 serialTraceEventOf 构造，
 * 序号由 trace 环形缓冲统一分配，断流状态由 trace 的 sourceLost 字段表达。这里只集中
 * 这三处被真实生产路径调用的函数，不改既有 debug_trace 输出形状，不预造 RTT 控制面。
 */

/** 构造现有 serial_event 事件视图（键集合与既有 debug_trace 输出一致）。 */
export function traceEventOf({
  source,
  streamRef,
  generation,
  runId,
  hostTime,
  hostMonotonic,
  clock,
  deviceTime,
  evidenceRef,
  text,
}) {
  return {
    source,
    streamRef,
    generation,
    runId,
    hostTime,
    hostMonotonic,
    clock,
    deviceTime,
    evidenceRef,
    text,
  };
}

/** 由 trace 环形缓冲为事件分配正整数 seq；分配后才进入可读事件列表。 */
export function assignTraceEventSeq(event, seq) {
  if (!Number.isInteger(seq) || seq <= 0) {
    throw new TypeError('trace event seq must be a positive integer');
  }
  event.seq = seq;
  return event;
}

/** trace 状态/读取里的断流事实：已确认丢失为 true，否则为 unknown。 */
export function traceSourceLostStateOf(trace) {
  return trace?.sourceLost === true ? true : 'unknown';
}
