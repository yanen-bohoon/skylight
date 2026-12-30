import { LineAssembler } from './line-assembler.js';
import { LogRingBuffer } from './log-ring-buffer.js';
import {
  DroppedLineLedger,
  DROPPED_LEDGER_ARCHIVED,
  DROPPED_LEDGER_LOST,
} from './dropped-ledger.js';
import {
  DATA_BITS_VALUES,
  DEFAULT_BAUD_RATE,
  DEFAULT_DATA_BITS,
  DEFAULT_FLOW,
  DEFAULT_PARITY,
  DEFAULT_RECONNECT_DELAYS_MS,
  DEFAULT_STOP_BITS,
  FLOW_VALUES,
  PARITY_VALUES,
  STOP_BITS_VALUES,
  parseSerialConfigureOptions,
} from './serial-open-options.js';
import { channelAxesOf, channelStateOf, interfacePresenceOf } from './session-state.js';
import {
  hostIsoTime,
  isPresenceEventType,
  lineEventOf,
  presenceEventOfState,
  presenceEventPayload,
} from './serial-event.js';

const OPEN_FAILED = 'port/open-failed';
const CLOSE_FAILED = 'session/close-failed';
const STREAM_FAILED = 'session/stream-failed';
const WRITE_FAILED = 'session/write-failed';
// Shared with serial-transport.js: non-enumerable carrier of the driver's
// eventual write-completion evidence (never part of the public write result).
const SERIAL_WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');
const DEVICE_OFFLINE = 'device/offline';
const DEVICE_TIMEOUT = 'device/timeout';
const DEVICE_AMBIGUOUS = 'device/ambiguous';
const ACTIVE_OPEN_STATES = ['connecting', 'connected', 'flashing', 'resuming'];
const TRANSIENT_OPEN_CODES = ['port/not-found', 'port/open-failed', 'device/offline'];
const DEVICE_REAPPEAR_EVENT_KIND = 'presence';
const DEVICE_OFFLINE_EVENT = '设备离线，等待重新出现';
const PRESENCE_EVENT_LIMIT = 256;
const DEFAULT_STATS_INTERVAL_MS = 1000;
// 33 ms keeps typing latency imperceptible while capping a flood at ~30 frames
// per second instead of one frame per USB packet.
const DEFAULT_DATA_FLUSH_INTERVAL_MS = 33;
// 一帧的硬上限，不随后面的缓冲容量变化：33 ms × 2000 行 ≈ 60 000 行/s，已经
// 高于任何串口的实际码率，再放大只会让单帧传输成本（JSON + 解析 + 渲染预算）
// 线性变差。这是「一帧最多多少行」的唯一裁决处，见 splitDataFrame()。
const MAX_PENDING_DATA_LINES = 2000;
const MAX_PENDING_DATA_BYTES = 256 * 1024;
const DEFAULT_PANEL_SNAPSHOT_MAX_LINES = 2000;
const DEFAULT_PANEL_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;

function normalizeDataBits(value) {
  return DATA_BITS_VALUES.includes(value) ? value : DEFAULT_DATA_BITS;
}

function normalizeParity(value) {
  return PARITY_VALUES.includes(value) ? value : DEFAULT_PARITY;
}

function normalizeStopBits(value) {
  return STOP_BITS_VALUES.includes(value) ? value : DEFAULT_STOP_BITS;
}

function normalizeFlow(value) {
  return FLOW_VALUES.includes(value) ? value : DEFAULT_FLOW;
}

const OPEN_ERROR_PATTERNS = [
  { code: 'port/busy', pattern: /access (?:is )?denied|\bebusy\b|\bbusy\b|被占用/i },
  { code: 'port/driver-missing', pattern: /driver|驱动/i },
  { code: 'port/not-found', pattern: /not found|cannot find|\benoent\b|no such file/i },
  { code: 'port/unsupported', pattern: /unsupported|not a serial|not a com/i },
];

/** Error with a stable Serial Log error code. */
export class SerialSessionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SerialSessionError';
    this.code = code;
    this.details = details;
  }
}

function causeOf(error) {
  const explicit = error !== null && typeof error === 'object'
    && error.details !== null && typeof error.details === 'object'
    ? error.details.cause
    : undefined;
  if (typeof explicit === 'string' && explicit !== '') return explicit;
  // 名字就是 Error 的话，它对「为什么」一个字也没说，宁可不写。
  const name = error instanceof Error ? error.name : undefined;
  return name === 'Error' ? undefined : name;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error);
}

function serialWriteErrorDetails(error) {
  const sourceDetails = error !== null && typeof error === 'object'
    && error.details !== null && typeof error.details === 'object' && !Array.isArray(error.details)
    ? error.details
    : null;
  if (sourceDetails !== null && sourceDetails.cause === 'DriverBackpressure') {
    const details = { ...sourceDetails };
    if (sourceDetails.submitted === false) details.submitted = false;
    else delete details.submitted;
    return details;
  }
  return { cause: error instanceof Error ? error.name : undefined };
}

function normalizeError(error, fallbackCode) {
  const message = errorMessage(error);
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('session/')
    ? error.code
    : fallbackCode;
  return new SerialSessionError(code, message, { cause: causeOf(error) });
}

/**
 * `configure()` 的失败保留 Host 域的 `port/*` / `session/*` 码（驱动拒绝参数
 * 与校验失败是两件事），其余底噪折成 `session/configure-failed`，并把驱动给的
 * `details`（例如 `fields`）原样带出去。
 */
function normalizeConfigureError(error) {
  const message = errorMessage(error);
  const rawCode = error !== null && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : '';
  const code = rawCode.startsWith('port/') || rawCode.startsWith('session/')
    ? rawCode
    : 'session/configure-failed';
  const own = error !== null && typeof error === 'object'
    && error.details !== null && typeof error.details === 'object'
    ? { ...error.details }
    : {};
  if (own.cause === undefined) {
    const cause = causeOf(error);
    if (cause !== undefined) own.cause = cause;
  }
  return new SerialSessionError(code, message, own);
}

/**
 * 驱动侧已经关掉端口时，`transport.close()` 的同义拒绝。
 *
 * `@serialport/stream` 在 `isOpen === false` 时给 `Error('Port is not open')`（没有 code）；
 * 本仓的 `SerialPortTransport` 也可能给 `port/not-open`。这两句都只说明"句柄已经交还"，
 * 不是"关不掉"，收尾路径必须把它当成功——否则会话永远留在注册表里。
 */
function isPortAlreadyClosed(error) {
  if (error === null || typeof error !== 'object') return false;
  if (error.code === 'port/not-open') return true;
  return error.message === 'Port is not open' || error.message === 'Serial port is not open';
}

function mapOpenErrorCode(error, message) {
  if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('port/')) {
    return error.code;
  }

  const text = `${message} ${error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''}`;
  for (const rule of OPEN_ERROR_PATTERNS) {
    if (rule.pattern.test(text)) return rule.code;
  }
  return OPEN_FAILED;
}

function normalizeOpenError(error) {
  const message = errorMessage(error);
  return new SerialSessionError(mapOpenErrorCode(error, message), message, { cause: causeOf(error) });
}

function normalizeWriteData(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof Uint8Array) return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  if (data !== null && typeof data === 'object' && data.type === 'Buffer' && Array.isArray(data.data)) {
    return Buffer.from(data.data);
  }
  throw new TypeError('SerialSession.write requires a string, Buffer, or Uint8Array');
}

function splitWriteLines(buffer) {
  if (buffer.length === 0) return [];
  const text = buffer.toString('utf8');
  const parts = text.split(/\r\n|\n|\r/);
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

function normalizeEchoText(text) {
  return typeof text === 'string'
    ? text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim()
    : '';
}

function normalizeReconnectDelays(value) {
  if (!Array.isArray(value)) return [...DEFAULT_RECONNECT_DELAYS_MS];
  const delays = value.filter((delay) => typeof delay === 'number' && Number.isFinite(delay) && delay >= 0);
  return delays.length > 0 ? delays : [...DEFAULT_RECONNECT_DELAYS_MS];
}

/**
 * Keep the newest panel-facing snapshot small. The panel renders at most 2000
 * rows and a burst stream can retain thousands of 64 KiB fragments; sending
 * the whole ring buffer on connect would block the Host in JSON.stringify and
 * the renderer in JSON.parse before the line cap could help.
 */
function tailLinesByBudget(lines, maxLines, maxBytes) {
  let start = Number.isInteger(maxLines) && maxLines > 0
    ? Math.max(0, lines.length - maxLines)
    : 0;
  if (Number.isFinite(maxBytes) && maxBytes > 0) {
    let bytes = 0;
    let first = lines.length;
    for (let index = lines.length - 1; index >= start; index -= 1) {
      const lineBytes = Buffer.byteLength(typeof lines[index]?.text === 'string' ? lines[index].text : '', 'utf8');
      if (bytes + lineBytes > maxBytes && bytes > 0) break;
      bytes += lineBytes;
      first = index;
    }
    start = first;
  }
  return lines.slice(start);
}

/**
 * One active serial session. The session owns the line assembler, the
 * transport lifecycle, and the frame stream consumed by subscribers.
 *
 * Recovery is always enabled: a transport close or error starts a bounded
 * reconnect loop. Every attempt resolves the stable port identity again, so a
 * native USB device that returns under a different COM port can be reopened.
 */
export class SerialSession {
  #transport = null;
  #fixedTransport = null;
  #transportFactory = null;
  #transportRelease = null;
  #transportUnsubscribers = [];
  #retiredTransports = [];
  #pendingTxWrites = [];
  #pendingTxSeq = 0;
  #closePromise = null;
  #listeners = new Set();
  #state = 'disconnected';
  #assembler;
  #flashAssembler;
  #buffer;
  #totalBytes = 0;
  #totalLines = 0;
  #statsTimer = null;
  #statsIntervalMs = DEFAULT_STATS_INTERVAL_MS;
  // Receive lines are coalesced before they reach a subscriber. A USB CDC
  // device reports one `data` event per 64-byte packet, so emitting one frame
  // per read turns a burst into tens of thousands of WebSocket messages per
  // second and stalls every viewer. The timer bounds the frame rate; the line
  // and byte caps bound one frame's size.
  #pendingData = [];
  // 与 #pendingData 一一对应的字节数：分帧时按硬上限切，不必重算一遍长度。
  #pendingDataLineBytes = [];
  #pendingDataBytes = 0;
  #pendingDataDropped = 0;
  // 丢行账本：两种口径都只在这里累加与查询。顺序是口径的一半——先落盘、
  // 再进环（见 #appendLines），所以归档数只在「挤出且已落盘」时结算。
  #ledger = new DroppedLineLedger();
  // 行游标（1 起）→ 该行首字节在原始 RX 逻辑流中的起始字节偏移（不含换行符）。
  #lineStreamOffsets = new Map();
  #lineStreamRawLengths = new Map();
  #nextStreamByteOffset = 0;
  #lastStateFrameAt = 0;
  #dataFlushTimer = null;
  #statsLastAt = 0;
  #statsLastBytes = 0;
  #statsLastLines = 0;
  #stableId = null;
  // 单调递增的会话代次：每次释放/成功重连/挂起/关闭都 +1，供异步恢复步骤与
  // 外部调用校验「还是不是同一个物理连接」；失败的探测/重连尝试不推进代次。
  #generation = 0;
  // 当前 transport 回调钉住的代次 pin；transport.open() 成功推进代次时同步更新。
  #transportPin = null;
  // 每次 attach 的不可变 token：固定 Transport 被新连接重新 attach 后，旧尝试
  // 只能撤销自己捕获的 attach，不能按对象身份误关新连接。
  #transportAttach = null;
  // 单调递增的传输打开尝试序号：初开重试、重连重试与恢复每次真实尝试 transport.open() 都 +1，
  // 供证据层区分同一代次内失败尝试与成功尝试的窗口行（失败尝试不得泄漏进最终会话）。
  #attempt = 0;
  // 当前传输实际绑定的设备身份快照，等待/重连/恢复之后都按它重新核对。
  #attachedIdentity = null;
  #resolvePort = null;
  #reconnectDelaysMs = [...DEFAULT_RECONNECT_DELAYS_MS];
  #writeTimeoutMs = 5000;
  #reconnectTimer = null;
  #reconnectGeneration = 0;
  #manualClose = false;
  #closing = false;
  // Bounded close-pending/degraded observation while a stream-initiated native
  // close has not been confirmed released by the driver.
  #closePending = null;
  // Terminal timeout settlement metadata so a late close keeps the fatal error
  // frame/snapshot consistent after the pending close record is cleared.
  #closeSettlement = null;
  // Explicit close failure metadata for the still-owned transport, used when
  // the transport itself has no closeState fallback (diagnostic snapshot only).
  #closeFailure = null;
  // 成功关闭是终态：之后再次 open() 必须拒绝，不能把关闭标志重置回可连接。
  #closed = false;
  #suspendedForFlash = false;
  #absenceTimeoutMs = 0;
  #absenceTimer = null;
  #waitForDeviceMs = 0;
  #lastSeen = null;
  #offlineSince = null;
  #reconnectAttempt = 0;
  #lossAnnounced = false;
  #onlineAnnounced = false;
  #lastErrorCode = null;
  // 泛化后的 presence waiter 集合：waitForOnline（kind:'online'）与 waitForPresence 共用
  // 同一套 settle/cleanup/定时器/abort；不写第二套轮询。
  #presenceWaiters = new Set();
  // 有界 presence 事件日志（最多最近 256 条）；cursor 从 1 起单调递增，与行游标无关。
  #presenceEvents = [];
  #presenceCursor = 0;
  #lastPresenceType = null;
  // 落盘写入器（由 SerialLogService 注入）。收数据从此只依赖磁盘：每装配出一行
  // 就同步入队，界面订不订阅、消费快不快都不影响它。
  #linePersister = null;
  // 原始字节写入器（与行日志同目录、独立有界队列）。只收 RX 原始 chunk；队列
  // 装不下或写失败时由它自己把缺口记进 lostBytes/gaps（§4.3）。
  #rawPersister = null;
  #enqueuedLines = 0;
  #persistFailure = null;
  #persistFailureAnnounced = false;

  constructor({
    id,
    path,
    baudRate = DEFAULT_BAUD_RATE,
    kind = 'unknown',
    chip = null,
    vendorId = null,
    productId = null,
    dataBits = DEFAULT_DATA_BITS,
    parity = DEFAULT_PARITY,
    stopBits = DEFAULT_STOP_BITS,
    flow = DEFAULT_FLOW,
    rts = false,
    dtr = false,
    transport,
    transportFactory,
    stableId,
    resolvePort,
    reconnectDelaysMs = DEFAULT_RECONNECT_DELAYS_MS,
    writeTimeoutMs = 5000,
    absenceTimeoutMs = 0,
    waitForDeviceMs = 0,
    maxLines = 100000,
    maxBytes = 32 * 1024 * 1024,
    maxLineChars = 64 * 1024,
    statsIntervalMs = DEFAULT_STATS_INTERVAL_MS,
  } = {}) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new TypeError('SerialSession requires a non-empty id');
    }
    const hasPath = typeof path === 'string' && path.length > 0;
    const hasStableId = typeof stableId === 'string' && stableId.length > 0;
    if (!hasPath && !hasStableId) {
      throw new TypeError('SerialSession requires a non-empty path or stableId');
    }
    this.#stableId = hasStableId ? stableId : null;

    this.id = id;
    this.path = hasPath ? path : '';
    this.baudRate = baudRate;
    this.kind = kind;
    this.chip = typeof chip === 'string' && chip !== '' ? chip : null;
    this.vendorId = typeof vendorId === 'string' && vendorId !== '' ? vendorId : null;
    this.productId = typeof productId === 'string' && productId !== '' ? productId : null;
    this.dataBits = normalizeDataBits(dataBits);
    this.parity = normalizeParity(parity);
    this.stopBits = normalizeStopBits(stopBits);
    this.flow = normalizeFlow(flow);
    this.rts = rts === true;
    this.dtr = dtr === true;
    this.#buffer = new LogRingBuffer({ maxLines, maxBytes });
    this.#assembler = new LineAssembler({ maxLineChars });
    this.#flashAssembler = new LineAssembler({ maxLineChars });
    this.#statsIntervalMs = typeof statsIntervalMs === 'number' && Number.isFinite(statsIntervalMs) && statsIntervalMs > 0
      ? statsIntervalMs
      : DEFAULT_STATS_INTERVAL_MS;
    this.#fixedTransport = transport ?? null;
    this.#transportFactory = transportFactory ?? null;
    this.#resolvePort = typeof resolvePort === 'function' ? resolvePort : null;
    this.#reconnectDelaysMs = normalizeReconnectDelays(reconnectDelaysMs);
    this.#writeTimeoutMs = Number.isFinite(writeTimeoutMs) && writeTimeoutMs > 0 ? Math.floor(writeTimeoutMs) : 5000;
    this.#absenceTimeoutMs = Number.isFinite(absenceTimeoutMs) && absenceTimeoutMs > 0
      ? Math.floor(absenceTimeoutMs)
      : 0;
    this.#waitForDeviceMs = Number.isFinite(waitForDeviceMs) && waitForDeviceMs > 0
      ? Math.floor(waitForDeviceMs)
      : 0;
  }

  getInfo() {
    const info = {
      id: this.id,
      path: this.path,
      baudRate: this.baudRate,
      dataBits: this.dataBits,
      parity: this.parity,
      stopBits: this.stopBits,
      flow: this.flow,
      rts: this.rts,
      dtr: this.dtr,
    };
    if (this.#stableId !== null) info.stableId = this.#stableId;
    if (typeof this.kind === 'string' && this.kind !== '' && this.kind !== 'unknown') info.kind = this.kind;
    if (this.chip !== null) info.chip = this.chip;
    if (this.vendorId !== null) info.vendorId = this.vendorId;
    if (this.productId !== null) info.productId = this.productId;
    info.state = this.#state;
    info.generation = this.#generation;
    info.lastSeen = this.#lastSeen;
    info.offlineSince = this.#offlineSince;
    info.reconnectAttempt = this.#reconnectAttempt;
    info.absenceTimeoutMs = this.#absenceTimeoutMs;
    const close = this.#closeSurfaceState();
    if (close !== null) {
      info.degraded = close.degraded === true;
      info.closePending = close.pending === true;
      info.failed = close.failed === true;
      info.closeFailed = close.failed === true;
      info.closePendingSince = close.since ?? null;
      info.closePendingTimeoutMs = close.timeoutMs ?? null;
      if (close.failed === true) {
        info.closeErrorCode = close.error?.code ?? null;
        info.closeErrorMessage = close.error?.message ?? null;
      }
    }
    return info;
  }

  getState() {
    return this.#state;
  }

  get degraded() {
    return this.#closeSurfaceState()?.degraded === true;
  }

  get closePending() {
    return this.#closeSurfaceState()?.pending === true;
  }

  get closeFailed() {
    return this.#closeSurfaceState()?.failed === true;
  }

  #isTerminalTimeoutError() {
    return this.#state === 'error' && this.#lastErrorCode === DEVICE_TIMEOUT;
  }

  #absenceTimeoutMessage() {
    return `设备离线超时（${this.#absenceTimeoutMs}ms），会话与日志仍保留`;
  }

  #transportCloseStateHasIssue(transport) {
    if (transport === null || transport === undefined || typeof transport.getCloseState !== 'function') return false;
    const closeState = transport.getCloseState();
    return closeState !== null && (closeState.pending === true
      || closeState.degraded === true
      || closeState.status === 'failed');
  }

  /**
   * The transports this session still owns whose OS handle has not been
   * confirmed released by the driver. Retired entries are always included;
   * the current #transport is included in every non-live state (reconnecting
   * is deliberately not exempt) and in a live state only when its own close
   * state already reports an unconfirmed close.
   */
  #unreleasedOwnedTransports() {
    const owned = [];
    for (const entry of this.#retiredTransports) {
      if (entry.released) continue;
      const transport = entry.transport;
      const openState = transport?.isOpen;
      if (openState === false) {
        entry.released = true;
        entry.error = null;
        continue;
      }
      if (entry.settled && entry.error === null && openState !== true) {
        entry.released = true;
        continue;
      }
      owned.push({ transport, entry });
    }
    // Entries marked released above (for example a late driver-confirmed close
    // observed by the open guard) must not keep their old Transport wrapper
    // reachable until some later release-view read or close happens to prune.
    this.#pruneRetiredTransports();
    const activeStates = ['connected', 'connecting', 'flashing', 'resuming'];
    const current = this.#transport;
    if (current !== null && current !== undefined && current.isOpen !== false) {
      const active = activeStates.includes(this.#state);
      if (!active || this.#transportCloseStateHasIssue(current)) {
        owned.push({ transport: current, entry: null });
      }
    }
    return owned;
  }

  #closeIssueFromTransport(transport) {
    if (transport === null || transport === undefined || typeof transport.getCloseState !== 'function') return null;
    const closeState = transport.getCloseState();
    if (closeState === null) return null;
    const failed = closeState.status === 'failed';
    const pending = !failed && closeState.pending === true;
    const degraded = !failed && closeState.degraded === true;
    if (!failed && !pending && !degraded) return null;
    return {
      status: failed ? 'failed' : (degraded ? 'degraded' : 'close-pending'),
      pending,
      degraded,
      failed,
      path: closeState.path ?? this.path,
      since: closeState.startedAt ?? null,
      timeoutMs: closeState.timeoutMs ?? null,
      error: closeState.error !== null && typeof closeState.error === 'object'
        ? { ...closeState.error }
        : (closeState.error ?? null),
    };
  }

  #derivedCloseIssue() {
    const owned = this.#unreleasedOwnedTransports();
    for (let index = owned.length - 1; index >= 0; index -= 1) {
      const issue = this.#closeIssueFromTransport(owned[index].transport);
      if (issue !== null) return issue;
    }
    for (let index = owned.length - 1; index >= 0; index -= 1) {
      const entry = owned[index].entry;
      if (entry === null || entry.error === null || entry.error === undefined) continue;
      const source = entry.error;
      return {
        status: 'failed',
        pending: false,
        degraded: false,
        failed: true,
        path: owned[index].transport?.path ?? this.path,
        since: null,
        timeoutMs: null,
        error: {
          name: typeof source.name === 'string' ? source.name : 'Error',
          message: typeof source.message === 'string' ? source.message : String(source),
          code: typeof source.code === 'string' ? source.code : null,
        },
      };
    }
    const fallback = this.#closeFailure;
    if (fallback !== null && owned.some((item) => item.transport === fallback.transport)) {
      return {
        ...fallback,
        error: fallback.error !== null && typeof fallback.error === 'object'
          ? { ...fallback.error }
          : fallback.error,
      };
    }
    return null;
  }

  #closeSurfaceState() {
    return this.#closePending ?? this.#closeSettlement ?? this.#derivedCloseIssue();
  }

  #hasUnreleasedTransport() {
    if (this.#closePending !== null
      && (this.#closePending.pending === true
        || this.#closePending.degraded === true
        || this.#closePending.failed === true)) {
      return true;
    }
    if (this.#state === 'reconnecting') return true;
    return this.#unreleasedOwnedTransports().length > 0;
  }

  /** Bounded close-pending/degraded/failed view, or null when no driver close issue is tracked. */
  getClosePendingState() {
    if (this.#closePending !== null) {
      const close = this.#closePending;
      return {
        ...close,
        error: close.error !== null && typeof close.error === 'object' ? { ...close.error } : (close.error ?? null),
      };
    }
    return this.#derivedCloseIssue();
  }

  /** 当前会话代次；每次传输断开/挂起/恢复/关闭都会递增。 */
  getGeneration() {
    return this.#generation;
  }

  /**
   * 旧传输/失败句柄的释放状态。只有最近一次关闭/迁移/配置换下的句柄全部确认交还
   * （或当前会话处于失败态且其句柄已确认释放）时 released 才为 true；服务据此决定
   * 是否允许退掉旧物理键。活动中的当前连接不算「旧句柄」。
   */
  getTransportReleaseState() {
    let released = true;
    let pending = false;
    let failed = false;
    let degraded = false;
    let closePending = false;
    let closeFailed = false;
    let closePendingSince = null;
    let closePendingTimeoutMs = null;
    let closeError = null;
    const noteCloseIssue = (closeState, fallback = null) => {
      if (closeState === null && fallback === null) return false;
      const isPending = closeState?.pending === true || fallback?.pending === true;
      const isDegraded = closeState?.degraded === true || fallback?.degraded === true;
      const isFailed = closeState?.status === 'failed' || fallback?.failed === true;
      if (!isPending && !isDegraded && !isFailed) return false;
      released = false;
      if (isPending) {
        pending = true;
        closePending = true;
      }
      if (isDegraded) degraded = true;
      if (isFailed) {
        failed = true;
        closeFailed = true;
      }
      closePendingSince = closeState?.startedAt ?? fallback?.since ?? closePendingSince;
      closePendingTimeoutMs = closeState?.timeoutMs ?? fallback?.timeoutMs ?? closePendingTimeoutMs;
      if (closeError === null) {
        const source = closeState?.error ?? fallback?.error ?? null;
        if (source !== null && typeof source === 'object') closeError = { ...source };
      }
      return true;
    };
    const owned = this.#unreleasedOwnedTransports();
    for (const { transport, entry } of owned) {
      released = false;
      const closeState = typeof transport?.getCloseState === 'function'
        ? transport.getCloseState()
        : null;
      if (entry !== null) {
        if (!entry.settled) pending = true;
        if (entry.error !== null) failed = true;
        const recognized = noteCloseIssue(closeState);
        if (!recognized && entry.error !== null) {
          closeFailed = true;
          if (closeError === null && typeof entry.error === 'object') closeError = { ...entry.error };
        }
      } else {
        const recognized = noteCloseIssue(closeState, this.#closePending);
        if (!recognized) {
          if (this.#state === 'reconnecting') {
            pending = true;
          } else {
            failed = true;
            closeFailed = true;
          }
        }
      }
    }
    if (this.#closePending !== null) noteCloseIssue(null, this.#closePending);
    this.#pruneRetiredTransports();
    return {
      released,
      pending,
      failed,
      degraded,
      closePending,
      closeFailed,
      closePendingSince: closePending ? closePendingSince : null,
      closePendingTimeoutMs: closePending ? closePendingTimeoutMs : null,
      closeError: closeError === null ? null : { ...closeError },
      retired: this.#retiredTransports.length,
    };
  }

  /** 独立状态轴（Channel.state / reachability / interfacePresence），不合成 connected 布尔。 */
  getChannelAxes() {
    return { ...channelAxesOf('serial', this.#state), generation: this.#generation };
  }

  /** 当前/最近一次传输打开尝试序号（每次 transport.open() 尝试递增，初开重试亦区分）。 */
  getAttempt() {
    return this.#attempt;
  }

  /** 最近一次非烧录挂起的物理掉线/迁移重连原因（供证据层区分烧录恢复与真实离线）。 */
  getLossCause() {
    return this.#lastLossCause ?? null;
  }

  #lastLossCause = null;

  /**
   * 唯一可信身份快照：会话持有的稳定身份与实际打开的端口路径成对绑定。
   * 外部动作（probe/erase/flash）每次调用前都用它核对目标，防止「探测后换设备」。
   */
  getIdentity() {
    return {
      id: this.id,
      path: this.path.length > 0 ? this.path : null,
      stableId: this.#stableId,
      generation: this.#generation,
      state: this.#state,
    };
  }

  getSnapshot() {
    return this.#snapshotFrame();
  }

  getStats() {
    const buffer = this.#buffer.getStats();
    const figure = this.#dropFigure(buffer.droppedLines);
    return {
      totalBytes: this.#totalBytes,
      totalLines: this.#totalLines,
      currentBufferLines: buffer.lines,
      currentBufferBytes: buffer.bytes,
      droppedLines: figure.droppedLines,
      archivedLines: figure.archivedLines,
    };
  }

  /**
   * 挂上落盘写入器。
   *
   * 写入器是同步入队的：`#appendLines` 调它不会把串口读取路径变成异步，也不等
   * 界面消费。写队列有界；装不下时写入器明确拒收并上报，串口读取继续，不被磁盘
   * 积压反向暂停。
   *
   * @param {{
   *   appendLines: (lines: Array<object>) => { accepted?: number, rejected?: number },
   *   stats?: () => { linesAccepted?: number, linesPersisted?: number, linesDurable?: number, queuedBytes?: number },
   * } | null} persister
   */
  setLinePersister(persister) {
    if (persister === null || persister === undefined) {
      this.#linePersister = null;
      return;
    }
    if (typeof persister.appendLines !== 'function') {
      throw new TypeError('line persister must provide appendLines()');
    }
    this.#linePersister = persister;
  }

  /**
   * 第三阶段：按会话行游标查归档 lines.ndjson 中该行的起始字节偏移（EvidenceRef）。
   * 写入器未挂接或该行未落入写入器时返回 null；不抛错、不触发 IO。
   */
  getLineOffset(lineCursor) {
    if (!Number.isInteger(lineCursor) || lineCursor < 1) return null;
    const persister = this.#linePersister;
    if (persister === null || typeof persister.offsetOfLine !== 'function') return null;
    try {
      const offset = persister.offsetOfLine(lineCursor);
      return Number.isInteger(offset) && offset >= 0 ? offset : null;
    } catch {
      return null;
    }
  }

  /**
   * 归档行记录：`{offsetBytes, length, sha256}`（evidenceRef log 形状）。
   * 写入器未挂接或该行未落入写入器时返回 null；不抛错、不触发 IO。
   */
  getLineArchiveRecord(lineCursor) {
    if (!Number.isInteger(lineCursor) || lineCursor < 1) return null;
    const persister = this.#linePersister;
    if (persister === null || typeof persister.recordOfLine !== 'function') {
      return null;
    }
    try {
      const record = persister.recordOfLine(lineCursor);
      if (record === null || typeof record !== 'object') return null;
      if (!Number.isInteger(record.offsetBytes) || record.offsetBytes < 0) return null;
      if (!Number.isInteger(record.length) || record.length < 0) return null;
      return {
        offsetBytes: record.offsetBytes,
        length: record.length,
        sha256: typeof record.sha256 === 'string' ? record.sha256 : null,
      };
    } catch {
      return null;
    }
  }

  /** 当前行归档的末尾字节偏移（gap/结束 evidenceRef 用）；无写入器返回 null。 */
  getLineEndOffset() {
    const persister = this.#linePersister;
    if (persister === null || typeof persister.endOffset !== 'function') return null;
    try {
      const value = persister.endOffset();
      return Number.isInteger(value) && value >= 0 ? value : null;
    } catch {
      return null;
    }
  }

  /**
   * 第三阶段：按行游标查该行在原始 RX 字节流中的起始字节偏移（raw evidenceRef.byteOffset）。
   * 在行组装源头记录，含跨帧断行/多字节 UTF-8 的精确字节位置；找不到返回 null。
   */
  getLineRawOffset(lineCursor) {
    if (!Number.isInteger(lineCursor) || lineCursor < 1) return null;
    return this.#lineStreamOffsets.get(lineCursor) ?? null;
  }

  /**
   * 第三阶段：该行文本在原始 RX 字节流中占用的真实字节数（不含行结束符）。正常 UTF-8
   * 行等于文本编码长度；拆分/非法字节被替换字符吸收的行按实际消费的源字节计。
   */
  getLineRawLength(lineCursor) {
    if (!Number.isInteger(lineCursor) || lineCursor < 1) return null;
    return this.#lineStreamRawLengths.get(lineCursor) ?? null;
  }

  /**
   * 挂上原始字节写入器（`serial_read.raw` / `serial_raw_read` 的数据源）。
   *
   * 与行写入器一样是同步入队，但不共享队列：raw 自己的有界队列装不下时明确
   * 记入 `lostBytes`/`gaps`，不反向暂停串口读取。挂接失败不在会话侧抛。
   *
   * @param {{ append: (chunk: Buffer|Uint8Array) => void, stats: () => object } | null} persister
   */
  setRawPersister(persister) {
    if (persister === null || persister === undefined) {
      this.#rawPersister = null;
      return;
    }
    if (typeof persister.append !== 'function') {
      throw new TypeError('raw persister must provide append()');
    }
    this.#rawPersister = persister;
  }

  /**
   * raw evidence 查询：按逻辑 RX 流偏移与长度取 `{byteOffset, length, sha256}`。
   * 未挂接、不可用或区间不在有界证据环内时返回 null（宁可无证据也不给错摘要）。
   */
  getRawEvidence(streamOffset, length) {
    if (!Number.isInteger(streamOffset) || streamOffset < 0) return null;
    if (!Number.isInteger(length) || length < 0) return null;
    const persister = this.#rawPersister;
    if (persister === null || typeof persister.evidenceAt !== 'function') return null;
    try {
      const value = persister.evidenceAt(streamOffset, length);
      if (value === null || typeof value !== 'object') return null;
      if (!Number.isInteger(value.byteOffset) || value.byteOffset < 0) return null;
      if (!Number.isInteger(value.length) || value.length < 0) return null;
      if (typeof value.sha256 !== 'string' || value.sha256 === '') return null;
      return { byteOffset: value.byteOffset, length: value.length, sha256: value.sha256 };
    } catch {
      return null;
    }
  }

  /**
   * `serial_read.raw` 摘要。只回冻结字段；不可用时只回 `available/reason`。
   * raw 的任何异常都降级为 `open-failed`，绝不让读取日志的调用炸掉。
   */
  getRawStatus() {
    const persister = this.#rawPersister;
    if (persister === null || typeof persister.stats !== 'function') {
      return { available: false, reason: 'disabled' };
    }
    try {
      const stats = persister.stats();
      if (stats?.available !== true) {
        return { available: false, reason: stats?.reason === 'open-failed' ? 'open-failed' : 'disabled' };
      }
      return {
        available: true,
        fileRef: stats.fileRef,
        streamBytes: Number.isSafeInteger(stats.streamBytes) ? stats.streamBytes : 0,
        persistedBytes: Number.isSafeInteger(stats.persistedBytes) ? stats.persistedBytes : 0,
        lostBytes: Number.isSafeInteger(stats.lostBytes) ? stats.lostBytes : 0,
        lostChunks: Number.isSafeInteger(stats.lostChunks) ? stats.lostChunks : 0,
        gaps: Array.isArray(stats.gaps)
          ? stats.gaps.map((gap) => ({ streamOffset: gap.streamOffset, bytes: gap.bytes }))
          : [],
      };
    } catch {
      return { available: false, reason: 'open-failed' };
    }
  }

  /**
   * 落盘诊断（三个口径 + 真实水位）：
   * - `acceptedLines`：已交给写队列（同步入队成功）；
   * - `persistedLines`：已写进文件（还没 fsync，断电可能丢）；
   * - `durableLines`：已 fsync 过（断电后能读回的那部分）；
   * - `configuredFsyncInterval`：配置的同步周期，**不是**最坏损失上界；
   * - `lastDurableAt`：最近一次成功 fsync 的时间（毫秒），从未成功为 null；
   * - `durabilityLag`：最老一条已接纳但未 durable 的行等了多久（实测，非配置推导）；
   * - `inFlightBytes`：还没确认 durable 的字节（队列 + 已写未 sync）。
   * - `crashWindowMs`：旧字段，保留兼容；值等于配置周期，语义同上。
   *
   * 只有 `durableLines` 能叫「已经持久化」。
   */
  getPersistenceStats() {
    const writer = typeof this.#linePersister?.stats === 'function' ? this.#linePersister.stats() : null;
    const configuredFsyncInterval = Number.isInteger(writer?.configuredFsyncInterval)
      ? writer.configuredFsyncInterval
      : (Number.isInteger(writer?.fsyncIntervalMs) ? writer.fsyncIntervalMs : 0);
    return {
      attached: this.#linePersister !== null,
      acceptedLines: Number.isInteger(writer?.linesAccepted) ? writer.linesAccepted : this.#enqueuedLines,
      persistedLines: Number.isInteger(writer?.linesPersisted) ? writer.linesPersisted : 0,
      durableLines: Number.isInteger(writer?.linesDurable) ? writer.linesDurable : 0,
      rejectedLines: this.#ledger.persistLost,
      queuedBytes: Number.isInteger(writer?.queuedBytes) ? writer.queuedBytes : 0,
      maxQueuedBytes: Number.isInteger(writer?.maxQueuedBytes) ? writer.maxQueuedBytes : 0,
      fsyncIntervalMs: Number.isInteger(writer?.fsyncIntervalMs) ? writer.fsyncIntervalMs : 0,
      configuredFsyncInterval,
      lastDurableAt: Number.isFinite(writer?.lastDurableAt) ? writer.lastDurableAt : null,
      durabilityLag: Number.isInteger(writer?.durabilityLag) && writer.durabilityLag >= 0
        ? writer.durabilityLag
        : 0,
      inFlightBytes: Number.isInteger(writer?.inFlightBytes) && writer.inFlightBytes >= 0
        ? writer.inFlightBytes
        : 0,
      crashWindowMs: Number.isInteger(writer?.crashWindowMs) ? writer.crashWindowMs : 0,
      drainTimedOut: writer?.drainTimedOut === true,
      failure: this.#persistFailure === null ? null : { ...this.#persistFailure },
    };
  }

  /**
   * 落盘失败的上报口。
   *
   * 复用既有 `dropped` 帧口径，只新增 `cause: 'persist-failed'`：面板的「已丢弃
   * N 行」提示会亮，不会静默降级成「只在内存里跑」。只报第一下，之后的行数持续
   * 累进 `droppedLines` 总账，避免磁盘满时每 33ms 刷一帧。
   *
   * 行为选择：上报后**继续读**，不为此暂停串口。理由在自测记录里：磁盘满/权限
   * 是外部状态，暂停读取只会让设备端堆到溢出、把「没落盘」变成「连界面也看不到」，
   * 与本卡要解决的问题相反。
   *
   * @param {{ code?: string, message?: string }} failure
   * @param {number} [lines] 这一下确认没能落盘的行数
   */
  notePersistFailure(failure, lines = 0) {
    const code = typeof failure?.code === 'string' && failure.code !== '' ? failure.code : 'logs/write-failed';
    const message = typeof failure?.message === 'string' && failure.message !== ''
      ? failure.message
      : '日志落盘失败';
    if (this.#persistFailure === null) this.#persistFailure = { code, message };
    const count = Number.isInteger(lines) && lines > 0 ? lines : 0;
    // 写入器报来的 `lostLines` 是「到目前为止一共丢了多少」的权威值（累加计数），
    // 所以账本按地板累加而不是相加：相加会把同一批行算两遍（评审的 4001 vs 4000）。
    this.#ledger.notePersistLost(count);
    if (this.#persistFailureAnnounced) return;
    this.#persistFailureAnnounced = true;
    // 先送掉已攒的界面帧，保证 dropped 帧排在它讲的那些行之后。
    this.#flushDataFrame();
    const figure = this.#dropFigure();
    this.#emit({
      type: 'dropped',
      cause: 'persist-failed',
      code,
      count,
      total: figure.droppedLines,
      archivedLines: figure.archivedLines,
      message: code === 'logs/queue-overflow'
        ? `日志写队列已满，新行被明确拒收（已收下的行仍继续排空落盘）：${message}`
        : `日志落盘失败，已停止写盘：${message}`,
    });
  }

  /**
   * Release the physical serial transport for an esptool operation without
   * destroying the session, its retained log buffer, subscribers, or
   * WebSocket. The session id and subscriber set stay intact.
   */
  async suspendForFlash() {
    if (this.#manualClose || this.#closing) {
      throw new SerialSessionError('session/closed', `Session ${this.id} was closed while suspending`);
    }
    if (this.#state === 'waiting-device') {
      throw new SerialSessionError(DEVICE_OFFLINE, `Session ${this.id} is waiting for the device; flashing is unavailable`);
    }
    if (this.#state === 'ambiguous') {
      throw new SerialSessionError(DEVICE_AMBIGUOUS, `Session ${this.id} matches multiple devices; choose one explicitly`);
    }
    if (this.#suspendedForFlash) return this;

    this.#suspendedForFlash = true;
    this.#generation += 1;
    const generation = this.#generation;
    this.#reconnectGeneration += 1;
    this.#cancelReconnect();
    this.#flush();

    try {
      await this.#releaseTransport();
    } catch (error) {
      if (generation !== this.#generation || this.#manualClose || this.#closing) {
        throw new SerialSessionError('session/closed', `Session ${this.id} was closed while suspending`);
      }
      this.#suspendedForFlash = false;
      const normalized = normalizeError(error, CLOSE_FAILED);
      this.#setState('error', normalized.message);
      throw normalized;
    }
    // 关掉传输期间设备可能被拔掉或换掉；恢复时按 session+generation 重新核对。
    if (generation !== this.#generation || this.#manualClose || this.#closing) {
      throw new SerialSessionError('session/closed', `Session ${this.id} was closed while suspending`);
    }

    this.#setState('flashing');
    return this;
  }

  /**
   * Append esptool output into the same bounded buffer as serial lines. The
   * resulting data frames carry `source: 'flash'`.
   */
  appendFlashOutput(text) {
    const source = typeof text === 'string' ? text : String(text ?? '');
    const lines = this.#flashAssembler.push(source, Date.now())
      .map((line) => ({ ...line, source: 'flash' }));
    if (lines.length > 0) this.#appendLines(lines);
  }

  /**
   * Append an AI workflow timeline event into the same shared log buffer.
   * These lines are visible to the human panel and to `serial_log`.
   */
  appendWorkflowEvent(text, kind = 'event', { eventKind } = {}) {
    const raw = typeof text === 'string' ? text : String(text ?? '');
    const parts = raw.split(/\r\n|\n|\r/);
    if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
    // 只接受四个可等待 presence 值；UI 继续按 kind 渲染，事件归一化按 eventKind。
    const extra = isPresenceEventType(eventKind) ? { eventKind } : {};
    const lines = (parts.length > 0 ? parts : ['']).map((part) => ({
      text: part,
      hostTime: Date.now(),
      source: 'agent',
      kind,
      ...extra,
    }));
    this.#appendLines(lines);
  }

  /**
   * 退出挂起窗口但不重开传输：烧录期间目标变更/关闭时由服务调用。
   * 目录为空进入 `waiting-device`（自动恢复），身份冲突/不确定进入 `ambiguous`；
   * 已关闭的会话只清理挂起标记，不产生迟到状态。
   */
  async abortFlashSuspension({ ambiguous = false, message = '烧录期间会话目标已变更或已关闭，已中止恢复', resolved = null } = {}) {
    if (!this.#suspendedForFlash) return this.#state;
    this.#suspendedForFlash = false;
    if (this.#manualClose || this.#closing || this.#closed) return this.#state;
    this.#flushFlashOutput();
    this.#flush();
    if (ambiguous) {
      this.#enterAmbiguous(resolved ?? { matches: [] });
      return this.#state;
    }
    this.#reconnectAttempt = 0;
    this.#lossAnnounced = false;
    this.#onlineAnnounced = false;
    this.#lastLossCause = 'flash-suspension-abort';
    this.#enterWaitingDevice(message);
    return this.#state;
  }

  /**
   * Reopen the transport after a flash operation. The session id, log buffer,
   * subscribers and WebSocket stay intact. On failure the session is preserved
   * in `waiting-device` with automatic recovery, or `ambiguous` if identity
   * cannot be resolved uniquely.
   */
  async resumeAfterFlash() {
    this.#flushFlashOutput();
    const generation = ++this.#generation;
    const closeGuard = () => this.#manualClose || this.#closing || generation !== this.#generation;
    if (closeGuard()) {
      throw new SerialSessionError('session/closed', `Session ${this.id} was closed while flashing`);
    }
    this.#setState('resuming');

    const resolved = await this.#resolveTarget(generation);
    if (closeGuard()) {
      throw new SerialSessionError('session/closed', `Session ${this.id} was closed while flashing`);
    }
    if (resolved?.ambiguous === true) {
      this.#suspendedForFlash = false;
      this.#enterAmbiguous(resolved);
      throw new SerialSessionError(DEVICE_AMBIGUOUS, this.#ambiguousMessage(resolved));
    }
    if (resolved === null) {
      this.#suspendedForFlash = false;
      this.#lastLossCause = 'flash-recovery-unverified';
      const error = new SerialSessionError(DEVICE_OFFLINE, '设备离线，等待重新出现');
      this.#enterWaitingDevice(error.message);
      throw error;
    }
    this.path = resolved.path;
    if (Number.isInteger(resolved.baudRate) && resolved.baudRate > 0) this.baudRate = resolved.baudRate;

    const transport = this.#createTransport();
    if (transport === null || typeof transport.open !== 'function') {
      this.#suspendedForFlash = false;
      const error = new SerialSessionError(OPEN_FAILED, 'No serial transport is available');
      this.#enterWaitingDevice(error.message);
      throw new SerialSessionError(DEVICE_OFFLINE, error.message);
    }

    this.#attempt += 1;
    this.#transport = transport;
    const attach = this.#attachTransport(transport);

    try {
      await transport.open();
      if (closeGuard()) {
        await this.#discardTransport(transport, attach);
        throw new SerialSessionError('session/closed', `Session ${this.id} was closed while resuming`);
      }
      if (typeof transport.setSignals === 'function') {
        await transport.setSignals({ dtr: this.dtr, rts: this.rts });
      }
      if (closeGuard()) {
        await this.#discardTransport(transport, attach);
        throw new SerialSessionError('session/closed', `Session ${this.id} was closed while resuming`);
      }
      if (closeGuard()) {
        await this.#discardTransport(transport, attach);
        throw new SerialSessionError('session/closed', `Session ${this.id} was closed while resuming`);
      }
      this.#markSeen();
      this.#reconnectAttempt = 0;
      this.#offlineSince = null;
      this.#lossAnnounced = false;
      this.#lastErrorCode = null;
      this.#cancelAbsenceTimer();
      this.#suspendedForFlash = false;
      this.#setState('connected');
      this.#startStats();
      return this;
    } catch (error) {
      if (closeGuard()) {
        await this.#discardTransport(transport, attach);
        throw new SerialSessionError('session/closed', `Session ${this.id} was closed while resuming`);
      }
      this.#suspendedForFlash = false;
      await this.#discardTransport(transport, attach);
      const normalized = normalizeOpenError(error);
      if (TRANSIENT_OPEN_CODES.includes(normalized.code)) {
        this.#enterWaitingDevice(normalized.message);
        throw new SerialSessionError(DEVICE_OFFLINE, normalized.message);
      }
      this.#lastErrorCode = normalized.code;
      this.#setState('error', normalized.message);
      throw normalized;
    }
  }

  /**
   * 独立硬复位（第二阶段）：通过已打开的串口控制线发送复位脉冲，不依赖 esptool 的
   * post-operation reset，也不借用调试工具/OpenOCD。保持会话与订阅不变；如果复位导致
   * 设备掉线/重枚举，既有传输关闭与重连路径负责迁移并保留 session id。
   *
   * @param {{ holdMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<{ applied: boolean, transportLost: boolean, error?: string }>}
   */
  async hardReset({ holdMs = 100, signal } = {}) {
    if (this.#manualClose || this.#closing || this.#closed) {
      throw new SerialSessionError('session/closed', `Session ${this.id} was closed`);
    }
    if (this.#state === 'ambiguous') {
      throw new SerialSessionError(DEVICE_AMBIGUOUS, `Session ${this.id} matches multiple devices; choose one explicitly`);
    }
    if (this.#state !== 'connected') {
      throw new SerialSessionError(DEVICE_OFFLINE, `Session ${this.id} is not connected; cannot reset`);
    }
    if (signal?.aborted === true) {
      throw new SerialSessionError('session/aborted', 'The reset was aborted');
    }
    const transport = this.#transport;
    if (transport === null || typeof transport.setSignals !== 'function') {
      throw new SerialSessionError('session/not-connected', `Session ${this.id} has no reset-capable transport`);
    }
    const generation = this.#generation;
    const effectiveHold = Number.isFinite(holdMs) && holdMs >= 0 ? Math.floor(holdMs) : 100;
    let applied = false;
    try {
      // 复位是设备输出流的分界：先把复位前尚未换行的半行独立落账，避免复位后的
      // 第一条启动行与旧半行粘在一起；发送复位脉冲后再开始捕获新启动日志。
      this.flushPendingLine();
      await transport.setSignals({ dtr: false, rts: true });
      applied = true;
      if (effectiveHold > 0) {
        await new Promise((resolve, reject) => {
          let settled = false;
          let timer = null;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            reject(new SerialSessionError('session/aborted', 'The reset was aborted'));
          };
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          }, effectiveHold);
          timer.unref?.();
          if (signal?.aborted === true) {
            onAbort();
            return;
          }
          signal?.addEventListener?.('abort', onAbort, { once: true });
        });
      }
      if (this.#manualClose || this.#closing || this.#closed
        || generation !== this.#generation || this.#transport !== transport) {
        return { applied: true, transportLost: true };
      }
      await transport.setSignals({ dtr: false, rts: false });
      return { applied: true, transportLost: false };
    } catch (error) {
      if (applied && this.#transport === transport && generation === this.#generation
        && !this.#manualClose && !this.#closing && !this.#closed) {
        try {
          await transport.setSignals({ dtr: false, rts: false });
        } catch {
          // Restoring the reset line is best effort; the original error is reported.
        }
      }
      if (signal?.aborted === true || error?.code === 'session/aborted') {
        throw new SerialSessionError('session/aborted', 'The reset was aborted');
      }
      if (applied) {
        return {
          applied: true,
          transportLost: true,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      throw error instanceof SerialSessionError
        ? error
        : new SerialSessionError('session/reset-failed', error instanceof Error ? error.message : String(error));
    }
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('subscribe requires a function');
    // Flush first: the snapshot below already contains the unflushed lines, so
    // replaying them as a `data` frame would duplicate them in the new viewer.
    this.#flushDataFrame();
    this.#listeners.add(listener);
    listener(this.#snapshotFrame({
      maxLines: DEFAULT_PANEL_SNAPSHOT_MAX_LINES,
      maxBytes: DEFAULT_PANEL_SNAPSHOT_MAX_BYTES,
    }));
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Emit the coalesced receive frame now instead of waiting for the tick.
   *
   * Tests use it to keep their assertions synchronous; production code calls
   * it through `#setState`/`#emitStats`, which must not overtake unflushed
   * lines.
   */
  flushPendingData() {
    this.#flushDataFrame();
  }

  /**
   * Flush any unterminated RX half-line as its own line before a stream boundary
   * (reset/suspend) so later bytes can never glue onto the old partial text.
   */
  flushPendingLine() {
    this.#flush();
    this.#flushDataFrame();
  }

  checkWriteBackpressure() {
    if (this.#state !== 'connected') return;
    const transport = this.#transport;
    if (transport === null || typeof transport.checkWriteBackpressure !== 'function') return;
    try {
      transport.checkWriteBackpressure();
    } catch (error) {
      const code = error !== null && typeof error === 'object'
        && typeof error.code === 'string'
        && (error.code.startsWith('session/') || error.code.startsWith('port/'))
        ? error.code
        : WRITE_FAILED;
      throw new SerialSessionError(code, errorMessage(error), serialWriteErrorDetails(error));
    }
  }

  /**
   * Write bytes to the open transport, then append the written text to the
   * shared log buffer as TX lines. TX lines are emitted through the normal
   * `data` frame but are never fed back into the RX line assembler.
   *
   * @param {string | Buffer | Uint8Array} data
   * @param {{source?: string}} [options]
   * @returns {Promise<{bytesWritten: number}>}
   */
  async write(data, { source = 'human', generation } = {}) {
    if (typeof generation === 'number' && generation !== this.#generation) {
      throw new SerialSessionError(DEVICE_OFFLINE, `Session ${this.id} changed connection while writing`);
    }
    if (this.#state === 'waiting-device') {
      throw new SerialSessionError(DEVICE_OFFLINE, `Session ${this.id} is waiting for the device to come back`);
    }
    if (this.#state === 'ambiguous') {
      throw new SerialSessionError(DEVICE_AMBIGUOUS, `Session ${this.id} matches multiple devices; choose one explicitly`);
    }
    if (this.#state !== 'connected') {
      throw new SerialSessionError('session/not-connected', `Session ${this.id} is not connected`);
    }
    const transport = this.#transport;
    const writeGeneration = this.#generation;
    if (transport === null || typeof transport.write !== 'function') {
      throw new SerialSessionError('session/write-unavailable', `Session ${this.id} has no writable transport`);
    }

    const buffer = normalizeWriteData(data);
    const pendingWrite = this.#beginPendingWrite(splitWriteLines(buffer));
    let writeTimer = null;
    let transportResult = null;
    try {
      const timeout = new Promise((resolve, reject) => {
        writeTimer = setTimeout(() => {
          reject(new SerialSessionError('session/write-timeout', `Serial write timed out after ${this.#writeTimeoutMs}ms`));
        }, this.#writeTimeoutMs);
        if (writeTimer !== null && typeof writeTimer.unref === 'function') writeTimer.unref();
      });
      transportResult = await Promise.race([transport.write(buffer), timeout]);
    } catch (error) {
      const echoes = this.#finishPendingWrite(pendingWrite);
      if (writeGeneration !== this.#generation || this.#manualClose || this.#closing) {
        throw new SerialSessionError(DEVICE_OFFLINE, `Session ${this.id} changed connection while writing`);
      }
      this.#appendHeldEchoLines(echoes);
      const message = errorMessage(error);
      const code = error !== null && typeof error === 'object'
        && typeof error.code === 'string'
        && (error.code.startsWith('session/') || error.code.startsWith('port/'))
        ? error.code
        : WRITE_FAILED;
      if (code === 'session/write-timeout') {
        // 写入超时说明传输层没有应答。放开 transport，免得 COM 句柄停在一个
        // 不会再有读写的会话上，并把会话挪到可恢复状态。
        try {
          await this.#releaseTransport();
        } catch {
          // The transport is already gone; keep the original write error.
        }
        this.#enterWaitingDevice(message);
      }
      throw new SerialSessionError(code, message, serialWriteErrorDetails(error));
    } finally {
      if (writeTimer !== null) clearTimeout(writeTimer);
    }

    const echoes = this.#finishPendingWrite(pendingWrite);
    if (writeGeneration !== this.#generation || this.#manualClose || this.#closing) {
      throw new SerialSessionError(DEVICE_OFFLINE, `Session ${this.id} changed connection while writing`);
    }
    const sourceName = typeof source === 'string' && source.length > 0 ? source : 'human';
    // TX line precedes its pre-callback echo so evidence can consume the echo once.
    this.#appendWriteLines(buffer, sourceName);
    this.#appendHeldEchoLines(echoes);
    const result = { bytesWritten: buffer.length };
    const completion = transportResult !== null && typeof transportResult === 'object'
      ? transportResult[SERIAL_WRITE_COMPLETION]
      : undefined;
    if (completion !== undefined && completion !== null && typeof completion.then === 'function') {
      Object.defineProperty(result, SERIAL_WRITE_COMPLETION, {
        value: completion,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    return result;
  }

  /**
   * Open the one persistent session kind. With `waitForDeviceMs` = 0 an absent
   * device returns a preserved `waiting-device` session that recovers
   * automatically; a positive budget waits for the stable identity to appear
   * and rejects with `device/timeout` if it never does. Multiple matches are
   * never guessed (the session enters `ambiguous`).
   */
  async open({ beforeSubmit = null } = {}) {
    if (this.#closed || this.#closing) {
      throw new SerialSessionError('session/closed', `Session ${this.id} was closed`);
    }
    if (this.#hasUnreleasedTransport()) {
      // A degraded/failed or timed-out close still owns the old transport and
      // its OS handle, even after an explicit close cleared the cached record.
      // Opening a new transport here would abandon that handle and make the
      // service's physical-lock release check lie; keep the gate closed until
      // the driver-confirmed close settles.
      throw new SerialSessionError(
        'session/close-timeout',
        '串口还没有从上一次关闭中释放出来，暂时不能重新打开：请稍后再试一次；仍然失败请重新插拔设备或重启宿主。',
        { cause: 'SessionClosePending' },
      );
    }
    if (ACTIVE_OPEN_STATES.includes(this.#state)) {
      throw new SerialSessionError('session/already-open', `Session ${this.id} is already open`);
    }

    this.#manualClose = false;
    this.#suspendedForFlash = false;
    this.#closePending = null;
    this.#closeSettlement = null;
    this.#closeFailure = null;
    this.#cancelReconnect();
    this.#cancelAbsenceTimer();
    this.#reconnectGeneration += 1;
    this.#generation += 1;
    const openingGeneration = this.#generation;
    this.#reconnectAttempt = 0;
    this.#lossAnnounced = false;
    this.#onlineAnnounced = false;
    this.#lastErrorCode = null;
    this.#setState('connecting');

    const waitMs = this.#waitForDeviceMs;
    const deadline = waitMs > 0 ? Date.now() + waitMs : 0;
    let attempt = 0;
    let lastError = null;

    for (;;) {
      if (this.#manualClose || this.#closing || openingGeneration !== this.#generation) {
        throw new SerialSessionError('session/closed', `Session ${this.id} was closed while opening`);
      }

      const resolved = await this.#resolveTarget(openingGeneration);
      if (this.#manualClose || this.#closing || openingGeneration !== this.#generation) {
        throw new SerialSessionError('session/closed', `Session ${this.id} was closed while opening`);
      }
      if (resolved?.ambiguous === true) {
        this.#enterAmbiguous(resolved);
        throw new SerialSessionError(DEVICE_AMBIGUOUS, this.#ambiguousMessage(resolved));
      }

      // PR-1b P1-1：每次 #resolveTarget 枚举/等待结束后、提交底层 transport.open() 前同步复核接管状态；
      // 命中接管冲突时保持零 transport.open、不递增 #attempt、并将状态落回 error（供 retry 保留 error 态）。
      if (typeof beforeSubmit === 'function') {
        try {
          beforeSubmit({
            path: resolved?.path ?? (this.path || null),
            stableId: this.#stableId ?? null,
          });
        } catch (error) {
          this.#lastErrorCode = typeof error?.code === 'string' ? error.code : null;
          this.#setState('error', error instanceof Error ? error.message : String(error), this.#lastErrorCode);
          throw error;
        }
      }

      if (resolved !== null) {
        this.path = resolved.path;
        if (Number.isInteger(resolved.baudRate) && resolved.baudRate > 0) {
          this.baudRate = resolved.baudRate;
        }
        const transport = this.#createTransport();
        if (transport === null || typeof transport.open !== 'function') {
          lastError = new SerialSessionError(OPEN_FAILED, 'No serial transport is available');
        } else {
          this.#attempt += 1;
          this.#transport = transport;
          const attach = this.#attachTransport(transport);
          try {
            await transport.open();
            if (this.#manualClose || this.#closing || openingGeneration !== this.#generation) {
              await this.#discardTransport(transport, attach);
              throw new SerialSessionError('session/closed', `Session ${this.id} was closed while opening`);
            }
            if (typeof transport.setSignals === 'function') {
              await transport.setSignals({ dtr: this.dtr, rts: this.rts });
            }
            if (this.#manualClose || this.#closing || openingGeneration !== this.#generation) {
              await this.#discardTransport(transport, attach);
              throw new SerialSessionError('session/closed', `Session ${this.id} was closed while opening`);
            }
            this.#markSeen();
            this.#reconnectAttempt = 0;
            this.#offlineSince = null;
            this.#lossAnnounced = false;
            this.#lastErrorCode = null;
            this.#cancelAbsenceTimer();
            this.#setState('connected');
            this.#startStats();
            return this;
          } catch (error) {
            if (error?.code === 'session/closed') throw error;
            // 失败尝试窗口内尚未冲刷的数据帧先按本次尝试序号投递（证据层会按 attempt 丢弃），
            // 避免其延迟到下一次成功尝试时被误标记为该次尝试。
            this.#flushDataFrame();
            let discardError = null;
            try {
              await this.#discardTransport(transport, attach);
            } catch (closeError) {
              discardError = closeError;
            }
            if (openingGeneration !== this.#generation) {
              if (discardError !== null) throw normalizeError(discardError, CLOSE_FAILED);
              throw new SerialSessionError('session/closed', `Session ${this.id} was closed while opening`);
            }
            if (discardError !== null) {
              // A transport that refuses open because a previous close is still
              // pending is the reopened-session case: keep reporting it as a
              // transient open failure (waiting-device) while the retained
              // handle continues to block real release. Real configure/set
              // failures propagate close's true result below.
              if (error?.name !== 'SerialPortClosePendingError') {
                const normalizedClose = normalizeError(discardError, CLOSE_FAILED);
                const normalizedOpen = normalizeOpenError(error);
                normalizedClose.details = {
                  ...normalizedClose.details,
                  ...(normalizedOpen.code ? { openErrorCode: normalizedOpen.code } : {}),
                  ...(normalizedOpen.message ? { openErrorMessage: normalizedOpen.message } : {}),
                };
                this.#lastErrorCode = normalizedClose.code;
                this.#setState('error', normalizedClose.message, normalizedClose.code);
                throw normalizedClose;
              }
            }
            lastError = normalizeOpenError(error);
          }
        }
      }

      if (waitMs === 0) {
        if (this.#manualClose || this.#closing || openingGeneration !== this.#generation) {
          throw new SerialSessionError('session/closed', `Session ${this.id} was closed while opening`);
        }
        if (lastError !== null && !TRANSIENT_OPEN_CODES.includes(lastError.code)) {
          this.#lastErrorCode = lastError.code;
          this.#setState('error', lastError.message);
          throw lastError;
        }
        this.#beginPending(lastError === null ? undefined : lastError.message);
        return this;
      }

      if (Date.now() >= deadline) break;
      if (this.#manualClose || this.#closing || openingGeneration !== this.#generation) {
        throw new SerialSessionError('session/closed', `Session ${this.id} was closed while opening`);
      }
      const delay = this.#reconnectDelaysMs[Math.min(attempt, this.#reconnectDelaysMs.length - 1)];
      attempt += 1;
      await delayOf(delay);
    }

    const error = new SerialSessionError(
      DEVICE_TIMEOUT,
      `No device matched stableId ${this.#stableId ?? ''} within ${waitMs}ms`,
    );
    this.#lastErrorCode = DEVICE_TIMEOUT;
    this.#setState('error', error.message, DEVICE_TIMEOUT);
    throw error;
  }

  /**
   * Resolve the current port for this session. Returns `{path}` on a unique
   * match, `{ambiguous:true, matches}` on multiple candidates, or `null` when
   * the device is absent. A path-only session (no stableId, no resolvePort)
   * always targets its fixed path.
   */
  async #resolveTarget(generation = null) {
    const isCurrent = () => generation === null
      || (generation === this.#generation && !this.#manualClose && !this.#closing);
    if (this.#resolvePort !== null) {
      let resolved;
      try {
        resolved = await this.#resolvePort(generation, { isCurrent });
      } catch {
        return null;
      }
      if (!isCurrent()) return null;
      return resolved;
    }
    return this.path.length > 0 ? { path: this.path } : null;
  }

  /** Enter the pending `waiting-device` state for an initially absent device. */
  #beginPending(message) {
    this.#reconnectGeneration += 1;
    const generation = this.#reconnectGeneration;
    this.#reconnectAttempt = 0;
    this.#offlineSince = Date.now();
    this.#lossAnnounced = true;
    this.#onlineAnnounced = false;
    this.#setState('waiting-device', message ?? DEVICE_OFFLINE_EVENT, DEVICE_OFFLINE);
    this.#armAbsenceTimeout(generation);
    this.#schedulePresenceAttempt(generation, 0);
  }

  /**
   * Change line settings without replacing the session.
   *
   * - `connected`, only `baudRate` changed: apply in place through
   *   `transport.update()` (`serialport` `port.update`) and commit the new
   *   value only after the driver accepts it. A driver rejection leaves the
   *   stored baudRate untouched.
   * - `connected`, any framing field (`dataBits`/`parity`/`stopBits`/`flow`)
   *   changed: serialport's native `port.update()` cannot apply framing on an
   *   open handle. Commit the validated fields first, then reuse the reconnect
   *   machinery (`#beginReconnect` + `#createTransport`) to close the old port
   *   and reopen the same session with the new parameters. The session id,
   *   ring buffer and listeners stay intact; state goes
   *   `reconnecting → connected`. A reopen failure follows the existing
   *   reconnect/error path (transient opens keep retrying; other errors
   *   enter `error`) and is thrown to the
   *   caller instead of being reported as success.
   * - Offline states (`waiting-device`, `reconnecting`, `ambiguous`, `error`,
   *   `disconnected`, `flashing`): store the new values; the next transport
   *   created by reconnect/reopen picks them up.
   * - `connecting` / `resuming`: the transport is mid-open with the old
   *   settings; reject instead of silently storing a value that will not apply.
   *
   * @param {{ baudRate?: number, dataBits?: number, parity?: string, stopBits?: number, flow?: string }} patch
   * @returns {Promise<object>} the updated session info
   */
  async configure(patch) {
    const parsed = parseSerialConfigureOptions(patch);
    if (!parsed.ok) throw new SerialSessionError('session/validation-failed', parsed.message);
    const options = parsed.options;
    if (this.#state === 'connecting' || this.#state === 'resuming') {
      throw new SerialSessionError(
        'session/already-active',
        `Session ${this.id} is ${this.#state}; wait until it settles before changing settings`,
      );
    }
    const merged = {
      baudRate: options.baudRate ?? this.baudRate,
      dataBits: options.dataBits ?? this.dataBits,
      parity: options.parity ?? this.parity,
      stopBits: options.stopBits ?? this.stopBits,
      flow: options.flow ?? this.flow,
    };
    const changed = merged.baudRate !== this.baudRate
      || merged.dataBits !== this.dataBits
      || merged.parity !== this.parity
      || merged.stopBits !== this.stopBits
      || merged.flow !== this.flow;
    if (!changed) return this.getInfo();

    const framingChanged = merged.dataBits !== this.dataBits
      || merged.parity !== this.parity
      || merged.stopBits !== this.stopBits
      || merged.flow !== this.flow;

    if (this.#state === 'connected' && framingChanged) {
      // 先更新会话字段：随后 #createTransport() 必须拿到新参数重开。
      this.baudRate = merged.baudRate;
      this.dataBits = merged.dataBits;
      this.parity = merged.parity;
      this.stopBits = merged.stopBits;
      this.flow = merged.flow;
      return this.#reopenAfterConfigure();
    }

    if (this.#state === 'connected' && this.#transport !== null) {
      const transport = this.#transport;
      if (typeof transport.update !== 'function') {
        throw new SerialSessionError(
          'port/update-unsupported',
          '当前串口传输不支持在线修改参数',
          { cause: 'TransportUpdateMissing' },
        );
      }
      try {
        await transport.update({ ...merged });
      } catch (error) {
        throw normalizeConfigureError(error);
      }
    }
    this.baudRate = merged.baudRate;
    this.dataBits = merged.dataBits;
    this.parity = merged.parity;
    this.stopBits = merged.stopBits;
    this.flow = merged.flow;
    return this.getInfo();
  }

  /**
   * 受控重开（`configure` 修改 framing 时调用）：字段已更新。
   *
   * 复用 `#beginReconnect` 做代次/取消/状态迁移与 `#reconnectOnce` 的
   * `#createTransport()` 打开流程，但关闭旧端口要等句柄真正释放后再开新端口；
   * 第一次重开结果直接返回给调用方，失败时再交给现有重连/错误路径继续。
   */
  async #reopenAfterConfigure() {
    const message = '正在应用串口参数并重新打开端口';
    const oldTransport = this.#transport;
    const generation = this.#beginReconnect(message, false, { force: true, defer: true });
    if (generation === null) {
      throw new SerialSessionError('session/configure-failed', `Session ${this.id} cannot reopen now`);
    }
    if (oldTransport !== null) {
      // #beginReconnect detached the old transport; keep it in the unified
      // unreleased ownership list until close() really hands the handle back
      // so open guards, release views and lock reaping all observe the same
      // held handle while configure waits for the driver to release it.
      const releaseEntry = this.#trackRetiredTransport(oldTransport);
      try {
        await this.#discardTransport(oldTransport);
      } catch (error) {
        if (!isPortAlreadyClosed(error)) {
          if (releaseEntry !== null) {
            releaseEntry.settled = true;
            releaseEntry.error = normalizeError(error, CLOSE_FAILED);
            releaseEntry.released = oldTransport.isOpen === false;
            if (releaseEntry.released) {
              releaseEntry.error = null;
              this.#pruneRetiredTransports();
            }
          }
          const normalized = normalizeConfigureError(error);
          this.#lastErrorCode = normalized.code;
          this.#stopStats();
          this.#setState('error', normalized.message, normalized.code);
          throw normalized;
        }
      }
      if (releaseEntry !== null) {
        releaseEntry.settled = true;
        releaseEntry.error = null;
        releaseEntry.released = true;
        this.#pruneRetiredTransports();
      }
    }
    if (!this.#isReconnectCurrent(generation)) {
      throw new SerialSessionError('session/closed', `Session ${this.id} was closed while reopening`);
    }
    const outcome = await this.#reconnectOnce(generation, { keepBaudRate: true });
    if (outcome.ok) return this.getInfo();
    if (outcome.stale || !this.#isReconnectCurrent(generation)) {
      throw new SerialSessionError('session/closed', `Session ${this.id} was closed while reopening`);
    }
    if (outcome.ambiguous) {
      const error = new SerialSessionError(DEVICE_AMBIGUOUS, this.#ambiguousMessage(outcome.resolved));
      this.#enterAmbiguous(outcome.resolved);
      throw error;
    }
    const failure = outcome.error ?? new SerialSessionError(
      outcome.unresolved ? DEVICE_OFFLINE : OPEN_FAILED,
      outcome.unresolved ? '重新打开串口时设备不在线' : '重新打开串口失败',
    );
    this.#reconnectAttempt = 0;
    this.#lossAnnounced = false;
    this.#onlineAnnounced = false;
    this.#offlineSince = this.#offlineSince ?? Date.now();
    this.#enterWaitingDevice(failure.message);
    throw new SerialSessionError(DEVICE_OFFLINE, failure.message);
  }

  async close() {
    // A concurrent close (for example an open cancellation racing a user close)
    // shares the same in-flight result instead of reporting an empty success.
    if (this.#closePromise !== null) return this.#closePromise;
    const run = this.#performClose();
    this.#closePromise = run;
    try {
      return await run;
    } finally {
      if (this.#closePromise === run) this.#closePromise = null;
    }
  }

  async #performClose() {
    this.#manualClose = true;
    this.#closing = true;
    this.#suspendedForFlash = false;
    this.#closePending = null;
    this.#closeSettlement = null;
    this.#closeFailure = null;
    // 先把未换行的尾巴行与已缓冲的增量 data 帧按旧代次冲刷，再推进 generation：
    // close 前到达的 boot 行等不能以 authority+1 落盘并被证据层 future 门丢弃。
    this.#flush();
    this.#flushDataFrame();
    this.#generation += 1;
    this.#reconnectGeneration += 1;
    this.#cancelReconnect();
    this.#cancelAbsenceTimer();
    this.#stopStats();
    if (this.#state === 'disconnected' && this.#transport === null && !this.#hasPendingRetiredTransports()) {
      this.#closing = false;
      this.#closed = true;
      this.#setState('disconnected');
      return;
    }

    const closingGeneration = this.#generation;
    try {
      await this.#releaseTransport();
      await this.#releaseRetiredTransports();
    } catch (error) {
      const normalized = normalizeError(error, CLOSE_FAILED);
      this.#closing = false;
      const failedTransport = this.#transport;
      this.#closeFailure = {
        transport: failedTransport,
        status: 'failed',
        pending: false,
        degraded: false,
        failed: true,
        path: typeof failedTransport?.path === 'string' && failedTransport.path !== ''
          ? failedTransport.path
          : this.path,
        since: Date.now(),
        timeoutMs: null,
        error: {
          name: typeof normalized.name === 'string' ? normalized.name : 'Error',
          message: normalized.message,
          code: normalized.code ?? null,
        },
      };
      if (closingGeneration === this.#generation) {
        // 帧里必须带 code：同一条「断开失败」，驱动握句柄和读端进程没退出，处置不是一回事。
        this.#setState('error', normalized.message, normalized.code);
      }
      throw normalized;
    }

    this.#closing = false;
    this.#closed = true;
    if (closingGeneration === this.#generation) this.#setState('disconnected');
  }

  /**
   * Report that the physical device disappeared during a flash or probe
   * operation. The session is preserved in `waiting-device` and recovers when
   * the device returns.
   *
   * @param {string} [reason]
   * @returns {Promise<string>} the resulting session state
   */
  async noteDeviceLost(reason = '烧录期间设备离线') {
    const message = typeof reason === 'string' && reason.length > 0 ? reason : '烧录期间设备离线';
    this.#lastLossCause = 'device-lost';
    if (this.#manualClose || this.#closing) return this.#state;
    if (this.#suspendedForFlash) {
      this.#suspendedForFlash = false;
      this.#flushFlashOutput();
      this.#flush();
      this.#reconnectAttempt = 0;
      this.#lossAnnounced = false;
      this.#onlineAnnounced = false;
      this.#enterWaitingDevice(message);
      return this.#state;
    }
    if (this.#state === 'connected' || this.#state === 'connecting') {
      this.#handleTransportLoss(message, true);
    }
    return this.#state;
  }

  /**
   * 后台目录核对发现已连接设备被换机、降级成弱身份或目录报告身份/端口冲突：
   * 立即撤销旧连接的可写状态（关闭当前传输并进入 `ambiguous`），由人显式排除
   * 冲突后重开；不把已经无法确认的句柄继续当成可写目标。
   */
  async noteIdentityConflict(reason = '设备身份或端口出现冲突，已撤销连接', { matches = [] } = {}) {
    if (this.#manualClose || this.#closing || this.#closed) return this.#state;
    if (this.#suspendedForFlash) return this.#state;
    if (this.#state !== 'connected' && this.#state !== 'connecting') return this.#state;
    const message = typeof reason === 'string' && reason !== ''
      ? reason
      : '设备身份或端口出现冲突，已撤销连接';
    this.#generation += 1;
    this.#reconnectGeneration += 1;
    this.#cancelReconnect();
    this.#cancelAbsenceTimer();
    this.#stopStats();
    this.#flush();
    const transport = this.#transport;
    this.#transport = null;
    this.#detachTransport();
    if (transport !== null) this.#retireTransport(transport);
    this.#offlineSince = this.#offlineSince ?? Date.now();
    this.#lastErrorCode = DEVICE_AMBIGUOUS;
    this.#enterAmbiguous({ matches }, null, message);
    return this.#state;
  }

  /**
   * Resolve once the session reaches `connected`, or with `online:false` and
   * `timeout:true` when the bounded wait expires. Ambiguous matches reject
   * with `device/ambiguous`; a closed or timed-out session rejects with
   * `session/closed` / `device/timeout`.
   *
   * @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
   * @returns {Promise<{online: boolean, state: string, timeout?: boolean, lastSeen?: number | null}>}
   */
  async waitForOnline({ timeoutMs = 60000, signal } = {}) {
    if (this.#state === 'connected') {
      return { online: true, state: 'connected', lastSeen: this.#lastSeen };
    }
    if (this.#state === 'ambiguous') {
      throw new SerialSessionError(DEVICE_AMBIGUOUS, `Session ${this.id} matches multiple devices; choose one explicitly`);
    }
    if (this.#state === 'disconnected') {
      throw new SerialSessionError('session/closed', `Session ${this.id} is not open`);
    }
    if (this.#state === 'error') {
      const code = this.#lastErrorCode === DEVICE_TIMEOUT ? DEVICE_TIMEOUT : DEVICE_OFFLINE;
      throw new SerialSessionError(code, `Session ${this.id} is offline`);
    }
    if (signal?.aborted === true) {
      throw new SerialSessionError('session/aborted', 'The device wait was aborted');
    }

    const duration = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : 0;
    return this.#waitWithPresencePrimitive({
      waiter: { kind: 'online' },
      timeoutMs: duration,
      signal,
      onTimeout: () => ({ online: false, timeout: true, state: this.#state, lastSeen: this.#lastSeen }),
    });
  }

  /**
   * Wait for a presence event (`online`/`offline`/`ambiguous`/`suspended`) on this
   * session. Uses the same waiter/timer/abort/cleanup primitive as `waitForOnline`.
   *
   * Semantics (v3 §3.3/§3.4):
   *  - `afterCursor` omitted: start from now; a currently matching presence returns
   *    `status:'current'` + `observedAt` immediately (no fabricated event), otherwise
   *    wait for the next transition into the target presence.
   *  - `afterCursor` given: scan retained events with cursor > afterCursor first,
   *    otherwise wait for a future matching transition.
   *  - session `disconnected`/closed → `session/closed` with details.status
   *    'session-closed'; entering `ambiguous` with a non-ambiguous target →
   *    `device/ambiguous`; timeout resolves `{status:'timeout', timeout:true, ...}`.
   */
  async waitForPresence({ event = 'online', afterCursor, timeoutMs = 30000, signal } = {}) {
    if (!isPresenceEventType(event)) {
      throw new SerialSessionError('session/validation-failed', 'event must be one of online, offline, ambiguous, suspended');
    }
    if (afterCursor !== undefined && (!Number.isInteger(afterCursor) || afterCursor < 0)) {
      throw new SerialSessionError('session/validation-failed', 'afterCursor must be a non-negative integer');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
      throw new SerialSessionError('session/validation-failed', 'timeoutMs must be an integer between 1 and 60000');
    }
    const startedAt = Date.now();
    if (this.#state === 'disconnected') {
      throw new SerialSessionError('session/closed', `Session ${this.id} is closed`, {
        status: 'session-closed',
        elapsedMs: 0,
        sessionId: this.id,
        state: 'disconnected',
      });
    }
    if (afterCursor !== undefined) {
      if (afterCursor > this.#presenceCursor) {
        throw new SerialSessionError(
          'session/validation-failed',
          `afterCursor ${afterCursor} is ahead of the current presence cursor ${this.#presenceCursor}`,
          { cursor: this.#presenceCursor },
        );
      }
      const oldestCursor = this.#presenceEvents.length > 0
        ? this.#presenceEvents[0].cursor
        : this.#presenceCursor + 1;
      if (afterCursor < oldestCursor - 1) {
        throw new SerialSessionError(
          'session/cursor-expired',
          `afterCursor ${afterCursor} is older than the retained presence event window`,
          { oldestCursor },
        );
      }
      for (const record of this.#presenceEvents) {
        if (record.cursor > afterCursor && record.type === event) {
          return this.#presenceEventResult(record, startedAt);
        }
      }
    }
    if (this.#state === 'ambiguous' && event !== 'ambiguous') {
      throw new SerialSessionError(DEVICE_AMBIGUOUS, `Session ${this.id} matches multiple devices; choose one explicitly`);
    }
    if (afterCursor === undefined) {
      const currentPresence = presenceEventOfState(this.#state);
      if (currentPresence === event) {
        // 立即命中只是「当前已匹配」的观测，不是一次迁移：不伪造 event/游标，
        // observedAt 是本次调用的 Host 时刻；event 只留给 #presenceEvents 里的真实记录。
        return {
          status: 'current',
          observedAt: hostIsoTime(Date.now()),
          elapsedMs: 0,
          state: this.#state,
          presence: currentPresence,
          session: this.#presenceSession(),
        };
      }
    }
    if (signal?.aborted === true) {
      throw new SerialSessionError('session/aborted', 'The device wait was aborted');
    }
    const waiter = { kind: 'presence', event, afterCursor, startedAt };
    return this.#waitWithPresencePrimitive({
      waiter,
      timeoutMs,
      signal,
      onTimeout: () => ({
        status: 'timeout',
        timeout: true,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        state: this.#state,
        presence: interfacePresenceOf('serial', this.#state),
        session: this.#presenceSession(),
      }),
    });
  }

  /**
   * 第三阶段：按关键字等待行（event:"line"）。与 presence 等待共用同一套
   * waiter/timer/abort/close settle 原语，不轮询；断线/重连期间继续等同一个游标。
   *
   * - `afterCursor` 给出：先扫描保留窗口里 cursor > afterCursor 的匹配行，
   *   未命中则等新行；游标超前 → session/validation-failed，窗口已被挤出 →
   *   session/cursor-expired（带 oldestCursor）。
   * - `afterCursor` 省略：以当前总行数为基线，只等之后的新行。
   * - 只匹配设备 RX 行（跳过 host TX / flash / agent 工作流行）；包含关系区分大小写。
   * - 命中返回 `{status:'line', line:{cursor,text,timestamp,source,truncated,...}, session, gaps}`；
   *   超时返回 `{status:'timeout', timeout:true, ...}`（不是错误）。
   */
  async waitForLine({ contains, afterCursor, timeoutMs = 30000, signal } = {}) {
    if (typeof contains !== 'string' || contains.length === 0 || contains.length > 128) {
      throw new SerialSessionError('session/validation-failed', 'match.contains must be a non-empty string of at most 128 chars');
    }
    if (afterCursor !== undefined && (!Number.isInteger(afterCursor) || afterCursor < 0)) {
      throw new SerialSessionError('session/validation-failed', 'afterCursor must be a non-negative integer');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
      throw new SerialSessionError('session/validation-failed', 'timeoutMs must be an integer between 1 and 60000');
    }
    const startedAt = Date.now();
    if (this.#state === 'disconnected') {
      throw new SerialSessionError('session/closed', `Session ${this.id} is closed`, {
        status: 'session-closed',
        elapsedMs: 0,
        sessionId: this.id,
        state: 'disconnected',
      });
    }
    // 边界顺序：歧义目标、已中止信号、持久 error 状态都先于 afterCursor 窗口扫描拒绝。
    if (this.#state === 'ambiguous') {
      throw new SerialSessionError(DEVICE_AMBIGUOUS, `Session ${this.id} matches multiple devices; choose one explicitly`);
    }
    if (signal?.aborted === true) {
      throw new SerialSessionError('session/aborted', 'The line wait was aborted');
    }
    if (this.#state === 'error') {
      const code = this.#lastErrorCode === DEVICE_TIMEOUT ? DEVICE_TIMEOUT : (this.#lastErrorCode ?? DEVICE_OFFLINE);
      throw new SerialSessionError(code, `Session ${this.id} is in error state`, {
        status: 'session-error',
        state: 'error',
        sessionId: this.id,
      });
    }
    let baseline = this.#totalLines;
    if (afterCursor !== undefined) {
      baseline = afterCursor;
      if (afterCursor > this.#totalLines) {
        throw new SerialSessionError(
          'session/validation-failed',
          `afterCursor ${afterCursor} is ahead of the current line cursor ${this.#totalLines}`,
          { cursor: this.#totalLines },
        );
      }
      const { lines, firstSeq } = this.#lineWindow();
      const oldestCursor = lines.length > 0 ? firstSeq : this.#totalLines + 1;
      if (afterCursor < oldestCursor - 1) {
        throw new SerialSessionError(
          'session/cursor-expired',
          `afterCursor ${afterCursor} is older than the retained line window`,
          { oldestCursor },
        );
      }
      for (let index = 0; index < lines.length; index += 1) {
        const cursor = firstSeq + index;
        if (cursor <= afterCursor) continue;
        if (!this.#lineMatches(lines[index], contains)) continue;
        return this.#lineWaitHit(lines[index], cursor, startedAt, afterCursor);
      }
    }
    const waiter = { kind: 'line', contains, afterCursor: baseline, startedAt };
    return this.#waitWithPresencePrimitive({
      waiter,
      timeoutMs,
      signal,
      onTimeout: () => ({
        status: 'timeout',
        timeout: true,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        state: this.#state,
        presence: interfacePresenceOf('serial', this.#state),
        session: this.#presenceSession(),
        gaps: this.#lineGapsFor(baseline),
      }),
    });
  }

  #lineWindow() {
    const snapshot = this.#buffer.snapshot();
    const lines = Array.isArray(snapshot.lines) ? snapshot.lines : [];
    const firstSeq = this.#totalLines - lines.length + 1;
    return { lines, firstSeq };
  }

  #lineIsDeviceLine(line) {
    if (line === null || typeof line !== 'object') return false;
    if (line.kind === 'tx' || line.direction === 'tx') return false;
    if (line.source === 'agent' || line.source === 'flash') return false;
    return typeof line.text === 'string';
  }

  #lineMatches(line, contains) {
    if (!this.#lineIsDeviceLine(line)) return false;
    return line.text.includes(contains);
  }

  #lineGapsFor(afterCursor) {
    const gaps = [];
    if (Number.isInteger(afterCursor)) {
      const { firstSeq } = this.#lineWindow();
      if (afterCursor + 1 < firstSeq) {
        // 区间账本：只统计 (afterCursor, firstSeq) 缺口区间内的行去向，
        // 不把会话历史累计 archivedLines/droppedLines 冒充本区间值。
        // 区间账本：统计 (afterCursor, firstSeq) 缺口区间行数（与 afterCursor 语义一致），
        // 真丢取该区间对应份额，其余为已归档可补回，二者之和恒等于区间行数。
        const fromCursor = afterCursor + 1;
        const toCursor = firstSeq - 1;
        const count = toCursor - fromCursor + 1;
        const figure = this.#dropFigure();
        const retained = this.#buffer.getStats().lines;
        const evictedTotal = Math.max(0, this.#totalLines - retained);
        const beforeGapEvicted = Math.max(0, evictedTotal - count);
        const lostLines = Math.max(0, Math.min(count, figure.droppedLines - beforeGapEvicted));
        gaps.push({
          reason: 'dropped-lines',
          fromCursor,
          toCursor,
          count,
          archivedLines: count - lostLines,
          lostLines,
        });
      }
    }
    const raw = this.getRawStatus();
    if (raw?.available === true && Array.isArray(raw.gaps)) {
      for (const gap of raw.gaps.slice(-8)) {
        gaps.push({ reason: 'raw-gap', streamOffset: gap.streamOffset, bytes: gap.bytes });
      }
    }
    return gaps;
  }

  #lineWaitHit(line, cursor, startedAt, afterCursor) {
    const info = typeof this.getInfo === 'function' ? this.getInfo() : null;
    const port = typeof info?.path === 'string' ? info.path : '';
    const event = lineEventOf({ ...line, seq: cursor }, {
      port,
      fallbackHostTime: Date.now(),
    });
    return {
      status: 'line',
      line: { ...event, truncated: line?.truncated === true },
      elapsedMs: Math.max(0, Date.now() - startedAt),
      session: this.#presenceSession(),
      gaps: this.#lineGapsFor(afterCursor),
    };
  }

  /** 新行到达时结算 line waiter：按行序找第一条匹配行；断线/重连不取消等待。 */
  #settleLineWaiters(firstCursor, lines) {
    for (const waiter of [...this.#presenceWaiters]) {
      if (waiter.kind !== 'line') continue;
      for (let index = 0; index < lines.length; index += 1) {
        const cursor = firstCursor + index;
        if (cursor <= waiter.afterCursor) continue;
        if (!this.#lineMatches(lines[index], waiter.contains)) continue;
        waiter.resolve(this.#lineWaitHit(lines[index], cursor, waiter.startedAt, waiter.afterCursor));
        break;
      }
    }
  }

  /** 共用 waiter 原语：同一 settle/cleanup/timer/abort 路径，timer 一律 unref。 */
  #waitWithPresencePrimitive({ waiter, timeoutMs, signal, onTimeout }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const settle = (handler, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.#presenceWaiters.delete(waiter);
        signal?.removeEventListener?.('abort', onAbort);
        handler(value);
      };
      const onAbort = () => settle(reject, new SerialSessionError('session/aborted', 'The device wait was aborted'));
      waiter.resolve = (value) => settle(resolve, value);
      waiter.reject = (error) => settle(reject, error);

      this.#presenceWaiters.add(waiter);

      if (signal?.aborted === true) {
        settle(reject, new SerialSessionError('session/aborted', 'The device wait was aborted'));
        return;
      }
      if (typeof signal?.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          settle(resolve, onTimeout());
        }, Math.floor(timeoutMs));
        timer.unref?.();
      }
    });
  }

  #presenceSession() {
    const info = typeof this.getInfo === 'function' ? this.getInfo() : null;
    return {
      id: info?.id ?? this.id,
      path: typeof info?.path === 'string' ? info.path : (typeof this.path === 'string' ? this.path : ''),
      state: channelStateOf('serial', this.#state),
      presence: interfacePresenceOf('serial', this.#state),
    };
  }

  #presenceEventResult(record, startedAt) {
    return {
      status: 'event',
      event: presenceEventPayload(record),
      elapsedMs: Math.max(0, Date.now() - startedAt),
      session: this.#presenceSession(),
    };
  }

  #recordPresenceEvent(state, code) {
    // closing 过程中不新记录 presence 事件。
    if (this.#closing) return null;
    const presence = presenceEventOfState(state);
    if (presence === null || presence === this.#lastPresenceType) return null;
    const record = {
      cursor: this.#presenceCursor + 1,
      type: presence,
      hostTime: Date.now(),
      state,
      presence,
      port: typeof this.path === 'string' ? this.path : '',
      reason: typeof code === 'string' && code !== '' ? code : null,
      lineCursor: this.#totalLines + 1,
    };
    this.#presenceCursor = record.cursor;
    this.#lastPresenceType = presence;
    this.#presenceEvents.push(record);
    if (this.#presenceEvents.length > PRESENCE_EVENT_LIMIT) {
      this.#presenceEvents.splice(0, this.#presenceEvents.length - PRESENCE_EVENT_LIMIT);
    }
    return record;
  }

  async #releaseTransport() {
    if (this.#transportRelease !== null) return this.#transportRelease;
    const transport = this.#transport;
    if (transport === null) return;
    this.#detachTransport();
    return this.#ensureTransportRelease(transport);
  }

  #ensureTransportRelease(transport) {
    if (this.#transportRelease !== null) return this.#transportRelease;
    let closing = null;
    let closeThrew = null;
    if (typeof transport.close === 'function') {
      try {
        closing = transport.close();
      } catch (error) {
        closeThrew = error;
      }
    }
    const release = Promise.resolve().then(async () => {
      if (closeThrew !== null) {
        if (!isPortAlreadyClosed(closeThrew)) throw closeThrew;
      }
      if (closing !== null && closing !== undefined && typeof closing.then === 'function') {
        try {
          await closing;
        } catch (error) {
          // 驱动已经把端口关掉时，close 只剩两句话可说：「Port is not open」/`port/not-open`。
          // 那正是「句柄已经交还」，收尾必须算成功——否则一条掉线会话永远关不掉
          // （诊断报告 §2 R1：会话卡在列表里、writer 永不收尾）。
          if (!isPortAlreadyClosed(error)) throw error;
        }
      }
      if (this.#transport === transport) this.#transport = null;
    });
    this.#transportRelease = release;
    release.then(
      () => { if (this.#transportRelease === release) this.#transportRelease = null; },
      () => { if (this.#transportRelease === release) this.#transportRelease = null; },
    );
    return release;
  }

  /**
   * 终态清理（ADV-005）：只保留尚未确认交还句柄的 retired 条目；关闭已确认
   * 交还（released）的条目立即删除，避免长期反复重连时条目/被引用传输/锁扫描
   * 耗时线性增长。关闭失败且句柄仍被占用（未 released）的条目继续保留以便重试。
   */
  #pruneRetiredTransports() {
    if (!this.#retiredTransports.some((entry) => entry.released)) return;
    this.#retiredTransports = this.#retiredTransports.filter((entry) => !entry.released);
  }

  #trackRetiredTransport(transport) {
    if (transport === null || transport === undefined) return null;
    this.#pruneRetiredTransports();
    const existing = this.#retiredTransports.find((entry) => entry.transport === transport);
    if (existing !== undefined) return existing;
    const entry = { transport, released: false, settled: false, error: null, promise: null };
    this.#retiredTransports.push(entry);
    return entry;
  }

  #retireTransport(transport) {
    const entry = this.#trackRetiredTransport(transport);
    if (entry === null) return null;
    if (entry.settled || entry.released || entry.promise !== null) return entry;
    if (typeof transport.close !== 'function') {
      entry.released = true;
      entry.settled = true;
      this.#pruneRetiredTransports();
      return entry;
    }
    let closing;
    try {
      // Invoke close synchronously so handlers reacting to the loss observe the
      // transport as already closing; only the result is tracked asynchronously.
      closing = transport.close();
    } catch (error) {
      entry.settled = true;
      if (isPortAlreadyClosed(error)) {
        entry.released = true;
        entry.error = null;
      } else {
        entry.error = normalizeError(error, CLOSE_FAILED);
        entry.released = transport.isOpen === false;
      }
      this.#pruneRetiredTransports();
      return entry;
    }
    const run = Promise.resolve(closing);
    entry.promise = run;
    run.then(
      () => {
        entry.released = true;
        entry.settled = true;
        entry.error = null;
        this.#pruneRetiredTransports();
      },
      (error) => {
        entry.settled = true;
        if (isPortAlreadyClosed(error)) {
          entry.released = true;
          entry.error = null;
        } else {
          entry.error = normalizeError(error, CLOSE_FAILED);
          entry.released = transport.isOpen === false;
        }
        this.#pruneRetiredTransports();
      },
    );
    return entry;
  }

  #hasPendingRetiredTransports() {
    const pending = this.#retiredTransports.some((entry) => {
      if (entry.released) return false;
      if (entry.transport?.isOpen === false) {
        entry.released = true;
        entry.error = null;
        return false;
      }
      return true;
    });
    this.#pruneRetiredTransports();
    return pending;
  }

  async #releaseRetiredTransports() {
    for (const entry of [...this.#retiredTransports]) {
      if (entry.released) continue;
      const transport = entry.transport;
      if (transport === null || transport === undefined || transport.isOpen === false) {
        entry.released = true;
        entry.error = null;
        entry.settled = true;
        continue;
      }
      if (typeof transport.close !== 'function') {
        entry.released = true;
        entry.settled = true;
        continue;
      }
      try {
        await transport.close();
        entry.released = true;
        entry.settled = true;
        entry.error = null;
      } catch (error) {
        entry.settled = true;
        if (isPortAlreadyClosed(error)) {
          entry.released = true;
          entry.error = null;
        } else {
          entry.error = normalizeError(error, CLOSE_FAILED);
          entry.released = transport.isOpen === false;
          this.#pruneRetiredTransports();
          throw entry.error;
        }
      }
    }
    this.#pruneRetiredTransports();
  }

  #createTransport() {
    if (this.#transportFactory !== null) {
      return this.#transportFactory({
        id: this.id,
        path: this.path,
        baudRate: this.baudRate,
        kind: this.kind,
        dataBits: this.dataBits,
        parity: this.parity,
        stopBits: this.stopBits,
        flow: this.flow,
        rts: this.rts,
        dtr: this.dtr,
      });
    }
    return this.#fixedTransport;
  }

  #attachTransport(transport) {
    // 异步传输回调必须钉在 attach 当时的 generation：旧连接/旧代次迟到的 data/error/close
    // 一律丢弃，不能更新新代次的缓冲、presence 或状态迁移（RFC §2.3.2）。
    // 连接成功建立时同一 transport 会推进代次（#adoptConnectionGeneration），因此钉住的
    // 代次放在可变 pin 上，随当前 transport 同步；旧 transport 的 pin 永不更新。
    const pin = { generation: this.#generation };
    const attach = { transport, pin };
    this.#transportPin = pin;
    this.#transportAttach = attach;
    const current = () => this.#transport === transport && pin.generation === this.#generation;
    if (typeof transport.onData === 'function') {
      this.#transportUnsubscribers.push(transport.onData((chunk) => {
        if (current()) this.#handleData(chunk);
      }));
    }
    if (typeof transport.onError === 'function') {
      this.#transportUnsubscribers.push(transport.onError((error) => {
        if (current()) this.#handleError(error);
      }));
    }
    if (typeof transport.onClose === 'function') {
      this.#transportUnsubscribers.push(transport.onClose(() => {
        if (current()) this.#handleClose();
      }));
    }
    if (typeof transport.onClosePending === 'function') {
      this.#transportUnsubscribers.push(transport.onClosePending((closeState) => {
        if (current()) this.#handleClosePending(closeState);
      }));
    }
    if (typeof transport.onCloseFailed === 'function') {
      this.#transportUnsubscribers.push(transport.onCloseFailed((closeState) => {
        if (current()) this.#handleCloseFailed(closeState);
      }));
    }
    return attach;
  }

  #detachTransport(expected = null) {
    if (expected !== null && this.#transportAttach !== expected) return false;
    this.#transportPin = null;
    this.#transportAttach = null;
    for (const unsubscribe of this.#transportUnsubscribers.splice(0)) {
      try {
        unsubscribe?.();
      } catch {
        // Cleanup must not mask the session error.
      }
    }
    return true;
  }

  /**
   * 两个数：已归档（可从日志文件补回）与真丢（重载也补不回）。
   *
   * 口径不在这里挑，账本也只在这里结算：把环形缓冲的累计挤出量交给账本，
   * 它按「先落盘、再进环」定下的顺序把每一行分到两个数之一。
   */
  #dropFigure(bufferDroppedLines = this.#buffer.getStats().droppedLines) {
    this.#ledger.evict(bufferDroppedLines);
    return {
      archivedLines: this.#ledger.archived,
      droppedLines: this.#ledger.dropped,
    };
  }

  /**
   * 这一批行的累计丢失按“至少这么多”记进账本，绝不重复相加。
   *
   * `reported: true` 的行已经由写入器的 `onFailure` 报过（那时 `lines` 是累计值）；
   * 其余由这里按增量补，保持与会话旧口径一致的 4001 / 4000 那条线。
   */
  #raisePersistLost(lines) {
    this.#ledger.notePersistLost(this.#ledger.persistLost + lines);
  }

  /**
   * 把这一批行交给写入器。
   *
   * 位置在 `#queueDataFrame` **之前**、并且与界面消费完全无关：这就是「存和推」
   * 解耦的落点。
   *
   * 计数只有一个来源：写入器的 `linesLost` 通过 `onFailure` 报过来（作为基数），
   * 之后**没有被写入器计入**的拒绝才由这里补加（`reported: false`）。
   * 第一批被拒的行在两种来源里都出现，所以必须只算一次——否则会话总账会比
   * 写入器多出正好「首批被拒行数」（评审实测 4001 vs 4000、3 vs 2）。
   */
  #persistLines(lines, firstLineCursor = this.#totalLines + 1) {
    const persister = this.#linePersister;
    if (persister === null || lines.length === 0) return;
    let rejected = 0;
    let accepted = 0;
    let reported = false;
    try {
      const result = persister.appendLines(lines, { firstLineCursor });
      rejected = Number.isInteger(result?.rejected) ? result.rejected : 0;
      accepted = Number.isInteger(result?.accepted) ? result.accepted : (rejected > 0 ? 0 : lines.length);
      reported = result?.reported === true;
    } catch (error) {
      rejected = lines.length;
      // 走到这里说明写入器连「拒绝」都抛了：它没记过这一批，会话侧自己记。
      this.#ledger.decide(DROPPED_LEDGER_LOST, rejected);
      if (this.#persistFailureAnnounced) this.#raisePersistLost(rejected);
      else this.notePersistFailure({ code: 'logs/write-failed', message: errorMessage(error) }, rejected);
      return;
    }
    this.#enqueuedLines += accepted;
    // 已经交给归档写入器的行，挤出时算「可补回」；被拒的行挤出时什么都不加，
    // 因为它们的真丢在下面就已经记了（一笔一行，不许两头各算一次）。
    this.#ledger.decide(DROPPED_LEDGER_ARCHIVED, accepted);
    this.#ledger.decide(DROPPED_LEDGER_LOST, rejected);
    if (rejected <= 0) return;
    // 写入器已经把这一批算进 `linesLost` 并通过 onFailure 报过来了：不许再加一次。
    if (reported) return;
    if (this.#persistFailureAnnounced) this.#raisePersistLost(rejected);
    else this.notePersistFailure(this.#persistFailure ?? { code: 'logs/write-failed', message: '日志落盘失败' }, rejected);
  }

  #handleData(chunk) {
    this.#markSeen();
    // 先收原始字节、再装配行：boot log 的第一包不能在分帧前漏出 raw 管线。
    // 同步入队，raw 的任何异常都不许挡住串口读与行落盘（§4.5 失败隔离）。
    this.#appendRaw(chunk);
    const lines = this.#assembler.pushWithOffsets(chunk, Date.now());
    if (lines.length === 0) return;
    const immediate = [];
    for (const line of lines) {
      // A full-line echo can arrive before the write callback settles. Hold it
      // until TX is recorded, then replay it marked as echo so evidence never
      // mistakes it for a genuine RX line.
      if (!this.#stageEchoLine(line)) immediate.push(line);
    }
    if (immediate.length > 0) this.#appendLines(immediate, { coalesce: true, stripByteOffset: true });
  }

  #beginPendingWrite(parts) {
    if (!Array.isArray(parts) || parts.length === 0) return null;
    const remaining = parts.map(normalizeEchoText);
    if (remaining.length === 0) return null;
    const pending = { id: ++this.#pendingTxSeq, remaining, echoes: [] };
    this.#pendingTxWrites.push(pending);
    return pending;
  }

  #finishPendingWrite(pending) {
    if (pending === null || pending === undefined) return [];
    const index = this.#pendingTxWrites.indexOf(pending);
    if (index >= 0) this.#pendingTxWrites.splice(index, 1);
    return pending.echoes;
  }

  #stageEchoLine(line) {
    const text = normalizeEchoText(line?.text);
    if (text === '') return false;
    for (const pending of this.#pendingTxWrites) {
      if (pending.remaining.length > 0 && pending.remaining[0] === text) {
        pending.remaining.shift();
        pending.echoes.push(line);
        return true;
      }
    }
    return false;
  }

  #appendHeldEchoLines(lines) {
    if (!Array.isArray(lines) || lines.length === 0) return;
    this.#appendLines(
      lines.map((line) => ({ ...line, echo: true })),
      { coalesce: true, stripByteOffset: true },
    );
  }

  #appendRaw(chunk) {
    const persister = this.#rawPersister;
    if (persister === null) return;
    try {
      persister.append(chunk);
    } catch {
      // raw 写入器自身承诺不抛；这里再兜一层，坏掉只意味着这一段 raw 不可用。
    }
  }

  #handleError(error) {
    if (this.#suspendedForFlash || this.#state === 'reconnecting' || this.#manualClose || this.#closing) return;

    const normalized = normalizeError(error, STREAM_FAILED);
    // 写回调失败不是「传输丢了」：`write()` 自己已经把失败报给调用方，而读句柄
    // 通常还开着。以前这里一律按掉线处理，发一次 TX 就会走一遍
    // waiting-device → 重连，日志里凭空多出「设备离线 / 设备重新上线」两条。
    // 真正拔掉设备时 close/error 会由驱动另行发出，仍走下面的掉线路径。
    if (normalized.code === 'session/write-failed') return;
    // A terminal absence timeout must not be rewritten by late driver errors
    // emitted while the failed close settles; waitForOnline/service retry rely
    // on device/timeout remaining the terminal error code.
    if (this.#isTerminalTimeoutError()) return;
    if (this.#state === 'connected' || this.#state === 'connecting') {
      this.#handleTransportLoss(normalized.message, true);
      return;
    }
    if (this.#state === 'waiting-device' || this.#state === 'ambiguous') return;
    this.#lastErrorCode = normalized.message;
    this.#setState('error', normalized.message);
  }

  /**
   * Bounded degradation for a stream-initiated native close that never
   * answered. The handle is still owned by this transport, so the session
   * leaves "connected" without releasing the port or starting a reconnect
   * storm against the same-path gate; a late driver-confirmed close resumes
   * recovery lazily.
   */
  #handleClosePending(closeState) {
    if (this.#manualClose || this.#closing || this.#suspendedForFlash || this.#state === 'reconnecting') return;
    if (this.#state !== 'connected' && this.#state !== 'connecting') return;
    if (this.#closePending !== null) return;
    this.#closeSettlement = null;
    this.#closeFailure = null;
    const timeoutMs = Number.isFinite(closeState?.timeoutMs) ? closeState.timeoutMs : null;
    const since = Number.isFinite(closeState?.startedAt) ? closeState.startedAt : Date.now();
    this.#closePending = {
      status: 'degraded',
      pending: true,
      degraded: true,
      failed: false,
      path: typeof closeState?.path === 'string' && closeState.path !== '' ? closeState.path : this.path,
      since,
      timeoutMs,
      error: null,
    };
    this.#lastLossCause = 'close-pending';
    this.#flush();
    this.#flushDataFrame();
    this.#generation += 1;
    if (this.#transportPin !== null) this.#transportPin.generation = this.#generation;
    this.#reconnectGeneration += 1;
    this.#cancelReconnect();
    this.#cancelAbsenceTimer();
    this.#stopStats();
    this.#reconnectAttempt = 0;
    this.#offlineSince = this.#offlineSince ?? since;
    this.#lastErrorCode = 'session/close-timeout';
    this.#lossAnnounced = false;
    this.#onlineAnnounced = false;
    const message = timeoutMs !== null
      ? `串口关闭挂起，驱动仍握有句柄（超过 ${timeoutMs}ms 未释放），已降级为等待设备恢复`
      : '串口关闭挂起，驱动仍握有句柄，已降级为等待设备恢复';
    this.#setState('waiting-device', message, 'session/close-timeout');
    const generation = this.#reconnectGeneration;
    // A subscriber may synchronously close the session from the degraded
    // frame; in that case close() has already cancelled/invalidated this
    // generation and no absence timer may be armed afterwards.
    if (!this.#manualClose && !this.#closing && generation === this.#reconnectGeneration) {
      this.#armAbsenceTimeout(generation);
    }
  }

  #handleCloseFailed(closeState) {
    if (this.#manualClose || this.#closing || this.#suspendedForFlash) return;
    if (this.#closePending === null) return;
    if (this.#closePending.failed === true) return;
    const terminalTimeout = this.#isTerminalTimeoutError();
    this.#closeFailure = null;
    const error = closeState?.error !== null && typeof closeState?.error === 'object'
      ? { ...closeState.error }
      : null;
    this.#closePending = {
      ...this.#closePending,
      status: 'failed',
      pending: false,
      degraded: false,
      failed: true,
      error,
    };
    if (terminalTimeout) {
      // The absence timeout already became the terminal error. A late close
      // rejection must update release metadata without downgrading it back to
      // waiting-device (which would also make service.retry return null).
      this.#lastErrorCode = DEVICE_TIMEOUT;
      this.#setState('error', this.#absenceTimeoutMessage(), DEVICE_TIMEOUT);
      return;
    }
    this.#lastErrorCode = 'session/close-failed';
    const reason = typeof error?.message === 'string' && error.message !== ''
      ? error.message
      : 'Serial port close failed';
    this.#setState('waiting-device', `串口关闭失败：${reason}（句柄仍被驱动握持）`, 'session/close-failed');
  }

  #recoverFromClosePending() {
    const terminalTimeout = this.#isTerminalTimeoutError();
    const previousClose = this.#closePending;
    this.#closePending = null;
    this.#closeFailure = null;
    if (this.#manualClose || this.#closing || this.#suspendedForFlash) return;
    this.#flush();
    this.#flushDataFrame();
    this.#generation += 1;
    this.#reconnectGeneration += 1;
    const generation = this.#reconnectGeneration;
    this.#cancelReconnect();
    this.#cancelAbsenceTimer();
    this.#stopStats();
    const transport = this.#transport;
    this.#transport = null;
    this.#detachTransport();
    if (transport !== null) this.#retireTransport(transport);
    this.#reconnectAttempt = 0;
    this.#onlineAnnounced = false;
    this.#offlineSince = this.#offlineSince ?? Date.now();
    if (terminalTimeout) {
      this.#closeSettlement = {
        status: 'released',
        pending: false,
        degraded: false,
        failed: false,
        path: previousClose?.path ?? this.path,
        since: previousClose?.since ?? null,
        timeoutMs: previousClose?.timeoutMs ?? null,
        error: null,
      };
      this.#lastErrorCode = DEVICE_TIMEOUT;
      this.#setState('error', this.#absenceTimeoutMessage(), DEVICE_TIMEOUT);
      return;
    }
    this.#closeSettlement = null;
    this.#lastErrorCode = DEVICE_OFFLINE;
    this.#schedulePresenceAttempt(generation, 0);
    if (this.#isPresenceCurrent(generation)) this.#armAbsenceTimeout(generation);
  }

  #handleClose() {
    if (this.#suspendedForFlash || this.#state === 'reconnecting' || this.#manualClose || this.#closing) return;

    if (this.#closePending !== null) {
      this.#recoverFromClosePending();
      return;
    }
    if (this.#state === 'connected' || this.#state === 'connecting') {
      this.#handleTransportLoss(DEVICE_OFFLINE_EVENT);
      return;
    }
    if (this.#state === 'waiting-device' || this.#state === 'ambiguous') return;
    if (this.#state === 'disconnected' || this.#state === 'error') return;
    this.#flush();
    this.#stopStats();
    this.#setState('disconnected');
  }

  #markSeen() {
    this.#lastSeen = Date.now();
  }

  /**
   * Handle the loss of a transport: keep the session, its subscribers and its
   * buffer; enter `waiting-device`; and start a bounded backoff discovery loop
   * keyed by the stable id.
   */
  #handleTransportLoss(message, releaseTransport = false) {
    if (this.#manualClose || this.#closing || this.#suspendedForFlash) return;
    this.#closePending = null;
    this.#closeSettlement = null;
    this.#closeFailure = null;
    this.#lastLossCause = 'transport-closed';

    // 掉线前已到达的行/未换行尾巴先按旧代次落盘并冲刷，再推进 generation 与发离线帧；
    // 否则这些行会带 authority+1 被证据层 future 门丢弃。
    this.#flush();
    this.#flushDataFrame();
    this.#generation += 1;
    this.#reconnectGeneration += 1;
    const generation = this.#reconnectGeneration;
    this.#cancelReconnect();
    this.#cancelAbsenceTimer();
    this.#stopStats();

    const transport = this.#transport;
    this.#transport = null;
    this.#detachTransport();
    if (releaseTransport && transport !== null) {
      this.#retireTransport(transport);
    }

    this.#reconnectAttempt = 0;
    this.#lossAnnounced = false;
    this.#onlineAnnounced = false;
    this.#offlineSince = this.#offlineSince ?? Date.now();
    this.#lastErrorCode = DEVICE_OFFLINE;
    this.#enterWaitingDevice(message, { generation, announceLoss: true });
  }

  #enterWaitingDevice(message, { generation = null, announceLoss = true } = {}) {
    if (this.#manualClose || this.#closing) return;
    let current = generation;
    if (current === null) {
      this.#generation += 1;
      this.#reconnectGeneration += 1;
      this.#cancelReconnect();
      this.#cancelAbsenceTimer();
      this.#stopStats();
      this.#flush();
      this.#offlineSince = this.#offlineSince ?? Date.now();
      this.#lastErrorCode = DEVICE_OFFLINE;
      current = this.#reconnectGeneration;
    }
    if (announceLoss && !this.#lossAnnounced) {
      this.#lossAnnounced = true;
      this.appendWorkflowEvent(DEVICE_OFFLINE_EVENT, 'offline');
    }
    this.#setState('waiting-device', message ?? DEVICE_OFFLINE_EVENT, DEVICE_OFFLINE);
    this.#armAbsenceTimeout(current);
    this.#schedulePresenceAttempt(current, 0);
  }

  #armAbsenceTimeout(generation) {
    this.#cancelAbsenceTimer();
    if (this.#absenceTimeoutMs <= 0) return;
    const timer = setTimeout(() => {
      this.#absenceTimer = null;
      if (generation !== this.#reconnectGeneration || this.#manualClose || this.#closing || this.#suspendedForFlash) return;
      this.#cancelReconnect();
      this.#lastErrorCode = DEVICE_TIMEOUT;
      this.#setState(
        'error',
        `设备离线超时（${this.#absenceTimeoutMs}ms），会话与日志仍保留`,
        DEVICE_TIMEOUT,
      );
    }, this.#absenceTimeoutMs);
    timer.unref?.();
    this.#absenceTimer = timer;
  }

  #cancelAbsenceTimer() {
    if (this.#absenceTimer !== null) {
      clearTimeout(this.#absenceTimer);
      this.#absenceTimer = null;
    }
  }

  #adoptConnectionGeneration() {
    this.#generation += 1;
    if (this.#transportPin !== null) this.#transportPin.generation = this.#generation;
    return this.#generation;
  }

  #isPresenceCurrent(generation) {
    return generation === this.#reconnectGeneration
      && !this.#manualClose
      && !this.#closing
      && !this.#suspendedForFlash
      && (this.#state === 'waiting-device' || this.#state === 'connecting');
  }

  #schedulePresenceAttempt(generation, attempt) {
    if (!this.#isPresenceCurrent(generation)) return;
    // While the device is absent, keep discovery fast: the default backoff
    // climbs to 10s, which misses the boot banner once the device enumerates.
    const delays = this.#reconnectDelaysMs;
    const configured = attempt < delays.length ? delays[attempt] : delays[delays.length - 1];
    const delay = Math.min(configured, 250);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#attemptPresence(generation, attempt);
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  async #attemptPresence(generation, attempt) {
    if (!this.#isPresenceCurrent(generation)) return;

    let resolved = null;
    try {
      resolved = this.#resolvePort !== null
        ? await this.#resolvePort(generation, { isCurrent: () => this.#isPresenceCurrent(generation) })
        : (this.path.length > 0 ? { path: this.path } : null);
    } catch {
      resolved = null;
    }
    if (!this.#isPresenceCurrent(generation)) return;

    if (resolved !== null && resolved !== undefined && resolved.ambiguous === true) {
      this.#enterAmbiguous(resolved, generation);
      return;
    }
    if (resolved === null || resolved === undefined || typeof resolved.path !== 'string' || resolved.path.length === 0) {
      this.#schedulePresenceAttempt(generation, attempt + 1);
      return;
    }

    // 探测尝试不是连接代次推进：失败探测不改变 session/Channel generation，
    // 避免会话内部代次与注册表权威代次各涨各的（close 代次因此失配）。
    // 只有 open+setSignals 均成功（#setState('connected') 前的真实新连接）才推进 #generation。
    this.#attempt += 1;
    this.#reconnectAttempt += 1;
    const previousPath = this.path;
    this.path = resolved.path;
    if (Number.isInteger(resolved.baudRate) && resolved.baudRate > 0) {
      this.baudRate = resolved.baudRate;
    }
    if (!this.#onlineAnnounced) {
      this.#onlineAnnounced = true;
      this.appendWorkflowEvent(
        `设备重新上线，路径 ${previousPath.length > 0 ? previousPath : '（未知）'} → ${resolved.path}`,
        DEVICE_REAPPEAR_EVENT_KIND,
        { eventKind: 'online' },
      );
    }

    const transport = this.#createTransport();
    if (transport === null || typeof transport.open !== 'function') {
      this.#schedulePresenceAttempt(generation, attempt + 1);
      return;
    }

    this.#transport = transport;
    const attach = this.#attachTransport(transport);
    try {
      await transport.open();
      if (!this.#isPresenceCurrent(generation)) {
        await this.#discardAttemptTransport(transport, attach);
        return;
      }
      const openedGeneration = this.#generation;
      if (typeof transport.setSignals === 'function') {
        await transport.setSignals({ dtr: this.dtr, rts: this.rts });
      }
      if (!this.#isPresenceCurrent(generation) || openedGeneration !== this.#generation) {
        const closeError = await this.#discardAttemptTransport(transport, attach);
        if (closeError !== null) this.#failAttemptClose(closeError);
        return;
      }
      // 新连接真正建立（open+setSignals 均成功）才推进代次，并同步传输回调钉住的代次，
      // 紧接的 connected 状态帧把同一代次同步到注册表；失败尝试不改变 generation。
      this.#adoptConnectionGeneration();
      this.#markSeen();
      this.#offlineSince = null;
      this.#lossAnnounced = false;
      this.#lastErrorCode = null;
      this.#cancelAbsenceTimer();
      this.#setState('connected');
      this.#startStats();
    } catch (error) {
      this.#flushDataFrame();
      const closeError = await this.#discardAttemptTransport(transport, attach);
      if (!this.#isPresenceCurrent(generation)) {
        if (closeError !== null) this.#failAttemptClose(closeError);
        return;
      }
      if (closeError !== null) {
        this.#failAttemptClose(closeError);
        return;
      }
      this.#lastErrorCode = normalizeOpenError(error).code;
      this.#schedulePresenceAttempt(generation, attempt + 1);
    }
  }

  async #discardAttemptTransport(transport, attach = null) {
    try {
      await this.#discardTransport(transport, attach);
      return null;
    } catch (error) {
      return normalizeError(error, CLOSE_FAILED);
    }
  }

  #failAttemptClose(error) {
    this.#lastErrorCode = error.code;
    this.#setState('error', error.message, error.code);
  }

  #ambiguousMessage(resolved) {
    const paths = Array.isArray(resolved?.matches)
      ? resolved.matches
        .map((match) => match?.path)
        .filter((path) => typeof path === 'string' && path.length > 0)
      : [];
    const suffix = paths.length > 0 ? `：${paths.join(', ')}` : '';
    return `多个串口匹配稳定标识 ${this.#stableId ?? ''}${suffix}，请人工选择端口`;
  }

  #enterAmbiguous(resolved, generation = null, message = null) {
    if (generation !== null && !this.#isPresenceCurrent(generation)) return;
    this.#generation += 1;
    this.#reconnectGeneration += 1;
    this.#cancelReconnect();
    this.#cancelAbsenceTimer();
    this.#stopStats();
    this.#lastErrorCode = DEVICE_AMBIGUOUS;
    const text = typeof message === 'string' && message !== '' ? message : this.#ambiguousMessage(resolved);
    this.#setState('ambiguous', text, DEVICE_AMBIGUOUS);
    this.appendWorkflowEvent(text, DEVICE_REAPPEAR_EVENT_KIND, { eventKind: 'ambiguous' });
  }

  #settlePresenceWaiters() {
    if (this.#presenceWaiters.size === 0) return;
    const waiters = [...this.#presenceWaiters];
    if (this.#state === 'disconnected') {
      for (const waiter of waiters) {
        if (waiter.kind === 'online') {
          waiter.reject(new SerialSessionError('session/closed', `Session ${this.id} is not open`));
        } else if (waiter.kind === 'line') {
          waiter.reject(new SerialSessionError('session/closed', `Session ${this.id} is closed`, {
            status: 'session-closed',
            elapsedMs: Math.max(0, Date.now() - waiter.startedAt),
            sessionId: this.id,
            state: 'disconnected',
          }));
        } else {
          waiter.reject(new SerialSessionError('session/closed', `Session ${this.id} is closed`, {
            status: 'session-closed',
            elapsedMs: Math.max(0, Date.now() - waiter.startedAt),
            sessionId: this.id,
            state: 'disconnected',
          }));
        }
      }
      return;
    }
    if (this.#state === 'ambiguous') {
      for (const waiter of waiters) {
        if (waiter.kind === 'line' || waiter.kind === 'online' || waiter.event !== 'ambiguous') {
          waiter.reject(new SerialSessionError(DEVICE_AMBIGUOUS, `Session ${this.id} matches multiple devices`));
        }
      }
    }
    if (this.#state === 'error') {
      const code = this.#lastErrorCode === DEVICE_TIMEOUT ? DEVICE_TIMEOUT : (this.#lastErrorCode ?? DEVICE_OFFLINE);
      for (const waiter of waiters) {
        if (waiter.kind === 'online') {
          waiter.reject(new SerialSessionError(code, `Session ${this.id} is offline`));
        } else if (waiter.kind === 'line') {
          waiter.reject(new SerialSessionError(code, `Session ${this.id} is in error state`, {
            status: 'session-error',
            state: 'error',
            sessionId: this.id,
          }));
        }
      }
    }
    if (this.#state === 'connected') {
      for (const waiter of waiters) {
        if (waiter.kind === 'online') {
          waiter.resolve({ online: true, state: 'connected', lastSeen: this.#lastSeen });
        }
      }
    }
    // presence waiter 只被“新记录且满足 cursor/type 条件”的事件 settle。
    const latest = this.#presenceEvents.length > 0 ? this.#presenceEvents[this.#presenceEvents.length - 1] : null;
    if (latest === null) return;
    for (const waiter of [...this.#presenceWaiters]) {
      if (waiter.kind !== 'presence') continue;
      if (latest.type !== waiter.event) continue;
      if (waiter.afterCursor !== undefined && latest.cursor <= waiter.afterCursor) continue;
      waiter.resolve(this.#presenceEventResult(latest, waiter.startedAt));
    }
  }

  /**
   * Controlled reopen for `configure()` framing changes: the generation and
   * cancellation bookkeeping stay shared with the normal recovery loop, but
   * `defer` leaves the first attempt to `#reconnectOnce` so its result can be
   * returned directly to the caller.
   */
  #beginReconnect(message, releaseTransport = false, { force = false, defer = false } = {}) {
    if (this.#suspendedForFlash || !force || this.#manualClose || this.#closing) {
      return null;
    }

    this.#generation += 1;
    this.#reconnectGeneration += 1;
    const generation = this.#reconnectGeneration;
    this.#cancelReconnect();
    this.#flush();

    const transport = this.#transport;
    this.#transport = null;
    this.#detachTransport();
    if (releaseTransport && transport !== null) {
      this.#retireTransport(transport);
    }

    this.#setState('reconnecting', message);
    if (!defer) this.#schedulePresenceAttempt(generation, 0);
    return generation;
  }

  #isReconnectCurrent(generation) {
    return generation === this.#reconnectGeneration && !this.#manualClose && !this.#closing && !this.#suspendedForFlash;
  }

  #cancelReconnect() {
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  /**
   * 单次重连尝试：解析目标端口（有 resolvePort 走发现；固定路径会话回落
   * 到当前 path）、用 `#createTransport()` 按当前会话字段建 transport 并打开。
   * 返回结果而不是自己排下一次重试，供受控重开（configure）与恢复循环共用。
   */
  async #reconnectOnce(generation, { keepBaudRate = false } = {}) {
    if (!this.#isReconnectCurrent(generation)) return { ok: false, stale: true };

    let resolved = null;
    try {
      if (this.#resolvePort !== null) {
        resolved = await this.#resolvePort(generation, { isCurrent: () => this.#isReconnectCurrent(generation) });
      }
      else if (typeof this.path === 'string' && this.path.length > 0) resolved = { path: this.path };
    } catch {
      resolved = null;
    }
    if (!this.#isReconnectCurrent(generation)) return { ok: false, stale: true };

    if (resolved !== null && resolved !== undefined && resolved.ambiguous === true) {
      return { ok: false, ambiguous: true, resolved };
    }

    if (
      resolved === null
      || typeof resolved !== 'object'
      || typeof resolved.path !== 'string'
      || resolved.path.length === 0
    ) {
      return { ok: false, unresolved: true };
    }

    this.#attempt += 1;
    this.path = resolved.path;
    if (!keepBaudRate && Number.isInteger(resolved.baudRate) && resolved.baudRate > 0) {
      this.baudRate = resolved.baudRate;
    }

    const transport = this.#createTransport();
    if (transport === null || typeof transport.open !== 'function') {
      return { ok: false, noTransport: true };
    }

    this.#transport = transport;
    const attach = this.#attachTransport(transport);

    try {
      await transport.open();
      if (!this.#isReconnectCurrent(generation)) {
        const closeError = await this.#discardAttemptTransport(transport, attach);
        return closeError === null
          ? { ok: false, stale: true }
          : { ok: false, stale: true, error: closeError };
      }
      const openedGeneration = this.#generation;
      if (typeof transport.setSignals === 'function') {
        await transport.setSignals({ dtr: this.dtr, rts: this.rts });
      }
      if (!this.#isReconnectCurrent(generation) || openedGeneration !== this.#generation) {
        const closeError = await this.#discardAttemptTransport(transport, attach);
        if (closeError !== null) this.#failAttemptClose(closeError);
        return closeError === null
          ? { ok: false, stale: true }
          : { ok: false, stale: true, error: closeError };
      }
      this.#adoptConnectionGeneration();
      this.#setState('connected');
      return { ok: true };
    } catch (error) {
      this.#flushDataFrame();
      const closeError = await this.#discardAttemptTransport(transport, attach);
      if (!this.#isReconnectCurrent(generation)) {
        if (closeError !== null) this.#failAttemptClose(closeError);
        return closeError === null
          ? { ok: false, stale: true }
          : { ok: false, stale: true, error: closeError };
      }
      if (closeError !== null) {
        this.#failAttemptClose(closeError);
        return { ok: false, error: closeError };
      }
      return { ok: false, error: normalizeOpenError(error) };
    }
  }

  async #discardTransport(transport, attach = null) {
    if (transport === null || transport === undefined) return;
    if (attach !== null && this.#transport === transport
      && this.#transportAttach !== null && this.#transportAttach !== attach) {
      // A newer connection is attached to the same (fixed) transport object.
      // This stale attempt only owns its captured attach and must not detach
      // or close the newer connection.
      return;
    }
    if (this.#transport === transport
      && (attach === null || this.#transportAttach === attach)) {
      this.#detachTransport(attach);
    }
    // Keep the reference until close() really succeeds; a failed close leaves
    // the handle on the session so later close() calls share/retry it.
    await this.#ensureTransportRelease(transport);
  }

  #flush() {
    const lines = this.#assembler.flushWithOffsets(Date.now());
    if (lines.length > 0) this.#appendLines(lines, { coalesce: true, stripByteOffset: true });
  }

  #flushFlashOutput() {
    const lines = this.#flashAssembler.flush(Date.now())
      .map((line) => ({ ...line, source: 'flash' }));
    if (lines.length > 0) this.#appendLines(lines);
  }

  #appendWriteLines(buffer, source) {
    const parts = splitWriteLines(buffer);
    if (parts.length === 0) return;
    const hostTime = Date.now();
    this.#appendLines(parts.map((text) => ({
      text,
      hostTime,
      source,
      kind: 'tx',
      direction: 'tx',
    })));
  }

  #appendLines(lines, { coalesce = false, stripByteOffset = false } = {}) {
    const firstCursor = this.#totalLines + 1;
    // 记录每个设备行游标对应的原始 RX 字节流偏移：优先用装配器源头给出的 byteOffset，
    // 合成行（tx/flash/agent 无 RX byteOffset）记当前逻辑流游标位置。
    for (let index = 0; index < lines.length; index += 1) {
      const byteOffset = lines[index]?.byteOffset;
      const cursor = firstCursor + index;
      const text = typeof lines[index]?.text === 'string' ? lines[index].text : String(lines[index]?.text ?? '');
      const rawLength = Number.isSafeInteger(lines[index]?.byteLength) && lines[index].byteLength >= 0
        ? lines[index].byteLength
        : Buffer.byteLength(text, 'utf8');
      if (Number.isSafeInteger(byteOffset) && byteOffset >= 0) {
        this.#lineStreamOffsets.set(cursor, byteOffset);
        this.#lineStreamRawLengths.set(cursor, rawLength);
        this.#nextStreamByteOffset = Math.max(this.#nextStreamByteOffset, byteOffset + rawLength);
      } else if (lines[index]?.source === 'flash' || lines[index]?.source === 'agent' || lines[index]?.kind === 'tx') {
        continue; // 非 RX 原始字节行不占 RX 字节流偏移。
      } else {
        this.#lineStreamOffsets.set(cursor, this.#nextStreamByteOffset);
        this.#lineStreamRawLengths.set(cursor, rawLength);
      }
    }
    if (stripByteOffset) {
      // 行对象本身保持既有白名单字段（不外泄内部 byteOffset/byteLength 到快照/持久化行格式）；
      // 字节偏移与真实跨度已在上方按游标记入内部表。
      for (let index = 0; index < lines.length; index += 1) {
        const { byteOffset: _ignored, byteLength: _ignoredLength, ...rest } = lines[index];
        lines[index] = rest;
      }
    }
    while (this.#lineStreamOffsets.size > 100000) {
      const oldestKey = this.#lineStreamOffsets.keys().next().value;
      if (oldestKey === undefined) break;
      this.#lineStreamOffsets.delete(oldestKey);
      this.#lineStreamRawLengths.delete(oldestKey);
    }
    // 落盘先行：这一行能不能留下，只取决于磁盘，不取决于后面有没有人订阅。
    this.#persistLines(lines, firstCursor);
    const bytes = [];
    for (const line of lines) bytes.push(Buffer.byteLength(line.text, 'utf8'));
    let total = 0;
    for (const value of bytes) total += value;
    this.#totalLines += lines.length;
    this.#totalBytes += total;

    const dropped = this.#buffer.append(lines);
    if (this.#presenceWaiters.size > 0) this.#settleLineWaiters(firstCursor, lines);
    if (coalesce) {
      this.#queueDataFrame(lines, bytes, dropped);
      return;
    }
    // Transmit and flash lines skip the batch, so anything received earlier
    // must reach viewers first; otherwise a TX line lands above the RX lines it
    // followed in the device stream.
    this.#flushDataFrame();
    for (const frame of splitDataFrame(lines, MAX_PENDING_DATA_LINES, bytes, MAX_PENDING_DATA_BYTES)) {
      this.#emit(frame);
    }
    if (dropped > 0) {
      // count 是「这一下被挤出多少行」这个事实；total 只报真丢。被挤出但已归档
      // 的行去 archivedLines，不许被说成丢了。
      const figure = this.#dropFigure();
      this.#emit({
        type: 'dropped',
        count: dropped,
        total: figure.droppedLines,
        archivedLines: figure.archivedLines,
      });
    }
  }

  /**
   * Hold received lines until the next flush tick. The ring buffer already has
   * them, so a snapshot is never stale; only the incremental `data` frames are
   * batched. A large burst flushes at once instead of waiting, so latency and
   * frame size stay bounded in both directions.
   */
  #queueDataFrame(lines, lineBytes, dropped) {
    for (const [index, line] of lines.entries()) {
      this.#pendingData.push(line);
      this.#pendingDataLineBytes.push(lineBytes[index]);
      this.#pendingDataBytes += lineBytes[index];
    }
    this.#pendingDataDropped += dropped;

    if (this.#pendingData.length >= MAX_PENDING_DATA_LINES
      || this.#pendingDataBytes >= MAX_PENDING_DATA_BYTES) {
      this.#flushDataFrame();
      return;
    }
    if (this.#dataFlushTimer !== null) return;
    this.#dataFlushTimer = setTimeout(() => {
      this.#dataFlushTimer = null;
      this.#flushDataFrame();
    }, DEFAULT_DATA_FLUSH_INTERVAL_MS);
    this.#dataFlushTimer.unref?.();
  }

  #flushDataFrame() {
    if (this.#dataFlushTimer !== null) {
      clearTimeout(this.#dataFlushTimer);
      this.#dataFlushTimer = null;
    }
    const lines = this.#pendingData;
    const lineBytes = this.#pendingDataLineBytes;
    const dropped = this.#pendingDataDropped;
    if (lines.length === 0 && dropped === 0) return;
    this.#pendingData = [];
    this.#pendingDataLineBytes = [];
    this.#pendingDataBytes = 0;
    this.#pendingDataDropped = 0;

    // 一个 chunk 一次读出几千行时，整段当一帧会打破「一帧最多 2000 行 /
    // 256 KiB」——渲染侧是按帧做预算的，所以这里按硬上限切开发。
    for (const frame of splitDataFrame(lines, MAX_PENDING_DATA_LINES, lineBytes, MAX_PENDING_DATA_BYTES)) {
      this.#emit(frame);
    }
    if (dropped > 0) {
      const figure = this.#dropFigure();
      this.#emit({
        type: 'dropped',
        count: dropped,
        total: figure.droppedLines,
        archivedLines: figure.archivedLines,
      });
    }
  }

  #snapshotFrame({ maxLines = null, maxBytes = null } = {}) {
    const snapshot = this.#buffer.snapshot();
    const lines = maxLines !== null || maxBytes !== null
      ? tailLinesByBudget(snapshot.lines, maxLines, maxBytes)
      : snapshot.lines;
    const frame = {
      type: 'snapshot',
      session: {
        id: this.id,
        path: this.path,
        baudRate: this.baudRate,
      },
      lines,
    };
    // 同一帧里给出两个数，客户端不必再自己维护第二本账。
    const figure = this.#dropFigure(snapshot.droppedLines);
    frame.droppedLines = figure.droppedLines;
    frame.archivedLines = figure.archivedLines;
    return frame;
  }

  #startStats() {
    this.#stopStats();
    this.#statsLastAt = Date.now();
    this.#statsLastBytes = this.#totalBytes;
    this.#statsLastLines = this.#totalLines;
    this.#statsTimer = setInterval(() => this.#emitStats(), this.#statsIntervalMs);
    this.#statsTimer.unref?.();
  }

  #stopStats() {
    if (this.#statsTimer !== null) {
      clearInterval(this.#statsTimer);
      this.#statsTimer = null;
    }
  }

  #emitStats() {
    // Keep frames ordered: a viewer must not see "1 line/s" before the lines.
    this.#flushDataFrame();
    const now = Date.now();
    const elapsed = Math.max(0, now - this.#statsLastAt) / 1000;
    const bytesPerSecond = elapsed > 0
      ? Math.round((this.#totalBytes - this.#statsLastBytes) / elapsed)
      : 0;
    const linesPerSecond = elapsed > 0
      ? Math.round((this.#totalLines - this.#statsLastLines) / elapsed)
      : 0;

    this.#statsLastAt = now;
    this.#statsLastBytes = this.#totalBytes;
    this.#statsLastLines = this.#totalLines;

    const figure = this.#dropFigure();
    this.#emit({
      type: 'stats',
      bytesPerSecond,
      linesPerSecond,
      totalBytes: this.#totalBytes,
      totalLines: this.#totalLines,
      droppedLines: figure.droppedLines,
      archivedLines: figure.archivedLines,
    });
  }

  #lossCauseForFrame(state) {
    if (state === 'waiting-device' || state === 'reconnecting' || state === 'disconnected') {
      return this.#lastLossCause ?? 'transport-closed';
    }
    return null;
  }

  #setState(state, message, code) {
    if (this.#state === state && message === undefined) {
      this.#settlePresenceWaiters();
      return;
    }
    // 显式关闭过程中的状态由 close() 自己收尾：异步恢复路径不许把已注销会话
    // 改回 connected 或补发迟到的状态帧（P1-2）。
    if (this.#closing) {
      this.#settlePresenceWaiters();
      return;
    }
    // 首次 open / 重连成功时，打开窗口（open / setSignals）内到达的 ROM 横幅属于新一代次上线后的字节，
    // 必须先发 state:'connected'（presence:'online'）再 flush 缓存的合并 data 帧，保证证据层在新 epoch 落盘。
    // 其余状态（尤其是结束会话/进入离线的状态）保持先 flush 旧行再发 state，避免行排到结束状态之后。
    const connectedTransition = state === 'connected';
    if (!connectedTransition) this.#flushDataFrame();
    this.#state = state;
    const nowMs = Date.now();
    // 同一毫秒内多次状态变化时把帧时间戳单调递增 1ms，保证证据层事件顺序可排序。
    this.#lastStateFrameAt = nowMs > this.#lastStateFrameAt ? nowMs : this.#lastStateFrameAt + 1;
    const frame = { type: 'state', state, at: this.#lastStateFrameAt };
    if (this.#lossCauseForFrame(state) !== null) frame.lossCause = this.#lossCauseForFrame(state);
    if (message !== undefined) frame.message = message;
    if (code !== undefined) frame.code = code;
    // Additive presence metadata so the panel can show the migrated path,
    // offline duration, and reconnect attempts without another RPC.
    frame.path = this.path;
    frame.generation = this.#generation;
    frame.lastSeen = this.#lastSeen;
    frame.offlineSince = this.#offlineSince;
    frame.reconnectAttempt = this.#reconnectAttempt;
    const close = this.#closeSurfaceState();
    if (close !== null) {
      frame.degraded = close.degraded === true;
      frame.closePending = close.pending === true;
      frame.closeFailed = close.failed === true;
      frame.closePendingSince = close.since ?? null;
      frame.closePendingTimeoutMs = close.timeoutMs ?? null;
      if (close.failed === true) frame.closeErrorCode = close.error?.code ?? null;
    }
    this.#emit(frame);
    // 先记录本次状态迁移对应的 presence 事件，再 settle waiter：同一 tick 的
    // 迁移若满足等待条件，事件优先于关闭/超时返回。
    this.#recordPresenceEvent(state, code);
    if (connectedTransition) this.#flushDataFrame();
    this.#settlePresenceWaiters();
  }

  #emit(frame) {
    for (const listener of [...this.#listeners]) {
      try {
        listener(frame);
      } catch {
        // One bad subscriber must not stop the serial reader or other subscribers.
      }
    }
  }
}

/**
 * 把一批行按「一帧最多多少行 / 多少字节」切开。
 *
 * 合帧上限（MAX_PENDING_DATA_LINES / MAX_PENDING_DATA_BYTES）只保证「攒到上限
 * 就立刻发」，并没有保证「一次 push 进来的几千行不会被整段发成一帧」。渲染侧
 * 是按帧做预算的，所以这里补上硬上限：环形缓冲再大、一次读进几万行，任何一帧
 * 也不会超过上限。
 */
function splitDataFrame(lines, maxLines, lineBytes, maxBytes = 0) {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const lineLimit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : lines.length;
  const byteLimit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : Number.POSITIVE_INFINITY;
  // 缺参时按行文本现算，而不是当成 0——当成 0 会静默绕过字节上限，将来新增调用点
  // 忘了传就再也守不住「一帧最多 256 KiB」。
  const bytesOf = (index) => {
    const given = lineBytes?.[index];
    if (Number.isFinite(given)) return given;
    const text = lines[index]?.text;
    return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0;
  };
  const frames = [];
  let start = 0;
  while (start < lines.length) {
    let end = Math.min(lines.length, start + lineLimit);
    let bytes = 0;
    for (let index = start; index < end; index += 1) bytes += bytesOf(index);
    // 字节超了就从尾巴上退，但至少留一行：单行本身就可能比一个小上限还长。
    while (end > start + 1 && bytes > byteLimit) {
      end -= 1;
      bytes -= bytesOf(end);
    }
    frames.push({ type: 'data', lines: lines.slice(start, end) });
    start = end;
  }
  return frames;
}

function delayOf(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
