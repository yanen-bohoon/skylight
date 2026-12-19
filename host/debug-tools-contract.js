/**
 * 明窗 Debug 五工具 v2.0 的冻结词汇（L0）。
 *
 * 五个公开 MCP 工具各自有独立名字与独立动作；它们**不**并入一个万能 `debug`
 * 命令串，也不占用既有 41 个公开动作的位置。动作名只在这里出现一次：MCP 面、
 * 动作分派行与测试都从这里取，避免三个地方各写一份字符串。
 *
 * 错误码采用 v2.0 第 2 节的建议集合（`invalid_argument` … `restore_failed`）。
 * 五工具在自己的边界上把内部 `device/*` / `session/*` 码显式映射一次；v1.3 起
 * 旧 D1/D4 壳入口已删除，不再保留旧入口的错误码兼容分支。
 *
 * L0：不 import 任何 host 服务，只放常量与小工具。
 */

/** 五个公开工具名，顺序即 `tools/list` 中追加的顺序。 */
export const DEBUG_TOOL_NAMES = Object.freeze([
  'debug_session',
  'debug_inspect',
  'debug_control',
  'debug_trace',
  'debug_experiment',
]);

/** 工具名 → 独立动作名。一个工具一个动作；没有第六个万能入口。 */
export const DEBUG_TOOL_ACTIONS = Object.freeze({
  debug_session: 'debug.session',
  debug_inspect: 'debug.inspect',
  debug_control: 'debug.control',
  debug_trace: 'debug.trace',
  debug_experiment: 'debug.experiment',
});

/** 五个动作名的扁平表（阅读顺序 = 工具顺序）。 */
export const DEBUG_ACTION_LIST = Object.freeze(Object.values(DEBUG_TOOL_ACTIONS));

/** v2.0 §2 的建议错误码；`cancelled` 是本仓库对“调用方取消”的补充，语义不与前者冲突。 */
export const DEBUG_ERROR_CODES = Object.freeze([
  'invalid_argument',
  'unsupported',
  'permission_denied',
  'request_conflict',
  'busy',
  'stale_session',
  'stale_stop',
  'needs_halt',
  'unsafe_read',
  'not_captured',
  'expired',
  'timeout',
  'disconnected',
  'state_unknown',
  'restore_failed',
  'cancelled',
]);

/** 每个工具允许的动作词表；服务在触碰任何资源前先按这张表判。 */
export const DEBUG_ACTIONS = Object.freeze({
  debug_session: Object.freeze(['probes', 'open', 'state', 'capabilities', 'close']),
  debug_inspect: Object.freeze(['read']),
  debug_control: Object.freeze([
    'plan', 'capture', 'halt', 'resume', 'reset', 'step',
    'breakpoint_set', 'breakpoint_remove', 'watchpoint_set', 'watchpoint_remove',
  ]),
  debug_trace: Object.freeze(['start', 'status', 'read', 'stop']),
  debug_experiment: Object.freeze(['plan', 'start', 'status', 'result', 'cancel']),
});

/** 五个工具共用的上限；超过时在触碰硬件前拒绝。 */
export const DEBUG_LIMITS = Object.freeze({
  maxSessions: 1,
  maxSnapshots: 16,
  snapshotTtlMs: 10 * 60 * 1000,
  maxItems: 32,
  maxRegistersPerItem: 16,
  maxMemoryBytesPerItem: 256,
  maxCaptureBytes: 4096,
  maxCaptureItems: 24,
  pauseBudgetDefaultMs: 1500,
  pauseBudgetMaxMs: 5000,
  maxTracesPerSession: 2,
  maxTraceEvents: 4096,
  maxTraceRead: 512,
  traceDurationDefaultMs: 30_000,
  traceDurationMaxMs: 600_000,
  planTtlMs: 5 * 60 * 1000,
  // S10 历史保留预算：活动任务与历史字节分开计量；历史按 TTL 与全局字节/条数封顶。
  maxRetainedTraces: 64,
  maxRetainedPlans: 64,
  maxRetainedExperiments: 64,
  maxHistoryBytes: 1024 * 1024,
  traceRetentionMs: 5 * 60 * 1000,
  experimentRetentionMs: 5 * 60 * 1000,
  planRetentionMs: 5 * 60 * 1000,
  // S9 迟到审计窗口：终态后同帧/短窗口内的迟到事件单独记账，不改写已冻结样本。
  experimentLateAuditWindowMs: 1_000,
  requestCacheSize: 64,
  closedSessionCacheSize: 16,
  maxStopEvents: 32,
  maxBreakpointsOwned: 16,
  maxWatchpointsOwned: 8,
});

/** 可读内存区：只声明 S3 内部 SRAM；未知 MMIO 一律 `unsafe_read`。 */
export const DEBUG_READ_RANGES = Object.freeze([
  Object.freeze({ start: 0x3fc88000, end: 0x3fcf0000, label: 'dram' }),
  Object.freeze({ start: 0x40370000, end: 0x403e0000, label: 'iram' }),
]);

/** 首批支持读取的寄存器名（只读、无副作用）。 */
export const DEBUG_REGISTER_NAMES = Object.freeze([
  'pc', 'ps', 'sp', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5',
  'epc1', 'exccause', 'excvaddr',
]);

/** 名字看起来有读副作用（FIFO 弹出、读清零）的寄存器/内存标签直接拒绝。 */
const SIDE_EFFECT_PATTERN = /(fifo|pop|rxd|txd|w1c|read.?clear|clear.?on.?read)/i;

export function registerNameHasSideEffect(name) {
  return typeof name === 'string' && SIDE_EFFECT_PATTERN.test(name);
}

/** 地址/长度/对齐与区域检查；返回原因或 null。 */
export function memoryRangeProblem(address, length) {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]+$/.test(address)) return 'address must be a hex string (0x...)';
  if (!Number.isInteger(length) || length <= 0 || length > DEBUG_LIMITS.maxMemoryBytesPerItem) {
    return `length must be an integer between 1 and ${DEBUG_LIMITS.maxMemoryBytesPerItem}`;
  }
  if (length % 4 !== 0) return 'length must be a multiple of 4';
  const start = Number.parseInt(address.slice(2), 16);
  if (!Number.isSafeInteger(start)) return 'address is out of range';
  if (start % 4 !== 0) return 'address must be 4-byte aligned';
  const end = start + length;
  if (!Number.isSafeInteger(end)) return 'address range overflows';
  const inRange = DEBUG_READ_RANGES.some((range) => start >= range.start && end <= range.end);
  return inRange ? null : 'address is outside the declared readable SRAM ranges';
}

/** v2 错误信封：阶段、是否可能已执行、可复查引用与安全下一步都在错误里。 */
export function debugError(code, message, {
  stage = 'preflight',
  executed = false,
  retryable = false,
  reference = null,
  next = null,
  details = undefined,
  ...extra
} = {}) {
  const error = {
    code,
    message,
    stage,
    executed: executed === true,
    retryable: retryable === true,
  };
  if (reference !== null && reference !== undefined) error.reference = reference;
  if (next !== null && next !== undefined) error.next = next;
  if (details !== null && typeof details === 'object') error.details = details;
  return { ok: false, error, ...extra };
}

/** 成功信封：值原样放在 `value`，与既有主机动作同形。 */
export function debugOk(value, extra = {}) {
  return { ok: true, value, ...extra };
}

/** 稳定指纹：键排序后 JSON；用于实验计划与请求幂等摘要，不用于安全哈希。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}
