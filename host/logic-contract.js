/**
 * Optional digital logic-analyzer module contract (L0, pure data).
 *
 * Independent of the core 17 MCP tools and of the public /rpc action families.
 * This file only declares vocabulary, limits, wire constants and small error
 * helpers; it imports no I/O, adapter or host service module.
 */

export const LOGIC_TOOL_NAMES = Object.freeze([
  'logic_session',
  'logic_capture',
  'logic_read',
  'logic_edges',
]);

export const LOGIC_TOOL_ACTIONS = Object.freeze({
  logic_session: 'logic.session',
  logic_capture: 'logic.capture',
  logic_read: 'logic.read',
  logic_edges: 'logic.edges',
});

export const LOGIC_ACTION_LIST = Object.freeze(Object.values(LOGIC_TOOL_ACTIONS));

export const LOGIC_SESSION_ACTIONS = Object.freeze(['list', 'open', 'close', 'status']);
export const LOGIC_CAPTURE_ACTIONS = Object.freeze(['config', 'start_burst', 'start_stream', 'stop']);
export const LOGIC_READ_ACTIONS = Object.freeze(['samples', 'events']);
export const LOGIC_EDGES_ACTIONS = Object.freeze(['edges', 'measure']);

/** Host audit actions for the optional logic module (same names as the tool actions). */
export const LOGIC_AUDIT_ACTION_LIST = LOGIC_ACTION_LIST;

/** Unified structured error codes (domain prefix `logic/`). */
export const LOGIC_ERROR_CODES = Object.freeze({
  DEVICE_UNKNOWN: 'logic/device-unknown',
  DEVICE_AMBIGUOUS: 'logic/device-ambiguous',
  LEASE_CONFLICT: 'logic/lease-conflict',
  UNSUPPORTED: 'logic/unsupported',
  INVALID_ARGUMENT: 'logic/invalid-argument',
  STATE_UNKNOWN: 'logic/state-unknown',
  TIMEOUT: 'logic/timeout',
  PROTOCOL_ERROR: 'logic/protocol-error',
  SESSION_UNKNOWN: 'logic/session-unknown',
  NOT_OPEN: 'logic/not-open',
  BUSY: 'logic/busy',
  CURSOR_EXPIRED: 'logic/cursor-expired',
  DISCONNECTED: 'logic/disconnected',
  NOT_FOUND: 'logic/not-found',
  COMMAND_FAILED: 'logic/command-failed',
  AUTHORIZATION_DENIED: 'logic/authorization-denied',
  AUDIT_UNAVAILABLE: 'logic/audit-unavailable',
});

/** Hard upper bounds for the logic module. */
export const LOGIC_LIMITS = Object.freeze({
  maxSessions: 32,
  maxCaptureBytes: 1_048_576,
  maxControlPayload: 4096,
  defaultPageBytes: 4096,
  maxPageBytes: 16384,
  maxEventsRing: 4096,
  defaultEventsLimit: 256,
  maxEventsLimit: 512,
  maxEdgesPage: 1024,
  maxMeasureSamples: 1_048_576,
  maxHostRingBytes: 1_048_576,
  defaultHostRingBytes: 1_048_576,
  readPollMs: 150,
  maxChannels: 16,
  commandTimeoutMs: 1500,
  handshakeTimeoutMs: 2000,
  startBurstTimeoutMs: 4000,
  stopTimeoutMs: 5000,
  readBurstTimeoutMs: 6000,
  closeTimeoutMs: 1500,
});

/**
 * Opaque edge paging cursor: bound to captureId, generation, selected channels,
 * sample index and channel offset within that selection.
 */
export function encodeEdgeCursor(sampleIndex, channelOffset = 0, binding = {}) {
  if (!Number.isSafeInteger(sampleIndex) || sampleIndex < 0
    || !Number.isSafeInteger(channelOffset) || channelOffset < 0) {
    throw new RangeError('edge cursor requires non-negative integer sample and channel offsets');
  }
  const source = binding !== null && typeof binding === 'object' ? binding : {};
  const captureId = typeof source.captureId === 'string' && source.captureId !== '' ? source.captureId : null;
  const generation = Number.isInteger(source.generation) && source.generation >= 0 ? source.generation : null;
  const channels = Array.isArray(source.channels) ? [...source.channels] : null;
  if (channels === null || channels.length === 0 || channels.length > 16
    || !channels.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 15)
    || channels.some((channel, index) => index > 0 && channel <= channels[index - 1])) {
    throw new RangeError('edge cursor requires a sorted unique channel selection');
  }
  return Buffer.from(JSON.stringify({
    v: 2,
    captureId,
    generation,
    channels,
    sampleIndex,
    channelOffset,
  }), 'utf8').toString('base64url');
}

export function decodeEdgeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 2) return null;
  const captureId = parsed.captureId === null ? null : parsed.captureId;
  if (captureId !== null && (typeof captureId !== 'string' || captureId.length === 0 || captureId.length > 200)) return null;
  const generation = parsed.generation === null ? null : parsed.generation;
  if (generation !== null && (!Number.isInteger(generation) || generation < 0)) return null;
  if (!Array.isArray(parsed.channels) || parsed.channels.length === 0 || parsed.channels.length > 16) return null;
  if (!parsed.channels.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 15)) return null;
  if (parsed.channels.some((channel, index) => index > 0 && channel <= parsed.channels[index - 1])) return null;
  if (!Number.isSafeInteger(parsed.sampleIndex) || parsed.sampleIndex < 0) return null;
  if (!Number.isSafeInteger(parsed.channelOffset) || parsed.channelOffset < 0) return null;
  return {
    captureId,
    generation,
    channels: parsed.channels,
    sampleIndex: parsed.sampleIndex,
    channelOffset: parsed.channelOffset,
  };
}

/* ───────────────────────── SKY1 / SKYL wire constants ───────────────────────── */

export const SKY_MAGIC = 'SKY1';
export const SKY_VERSION = 1;
export const SKY_HEADER_LEN = 32;
export const SKY_KIND_REQUEST = 1;
export const SKY_KIND_RESPONSE = 2;
export const SKY_FLAG_HEADER_ONLY_CRC = 1;
export const SKY_MAX_CONTROL_PAYLOAD = 4096;

export const SKY_OPCODES = Object.freeze({
  HELLO: 0x01,
  CAPABILITIES: 0x02,
  STATUS: 0x03,
  LA_CONFIG: 0x20,
  LA_START_BURST: 0x21,
  LA_READ_BURST: 0x22,
  LA_START_STREAM: 0x23,
  LA_STOP: 0x24,
  LA_STATUS: 0x25,
});

export const SKY_STATUS = Object.freeze({
  OK: 0,
  BAD_REQUEST: 1,
  UNSUPPORTED: 2,
  BAD_STATE: 3,
  TIMEOUT: 4,
  BUSY: 5,
});

export const SKY_STATUS_NAMES = Object.freeze({
  0: 'OK',
  1: 'BAD_REQUEST',
  2: 'UNSUPPORTED',
  3: 'BAD_STATE',
  4: 'TIMEOUT',
  5: 'BUSY',
});

export const SKYL_MAGIC = 'SKYL';
export const SKYL_HEADER_LEN = 12;
export const SKYL_MAX_PAYLOAD = 500;

export const LA_WIDTH_8 = 8;
export const LA_WIDTH_16 = 16;
export const LA_CONFIG_LEN = 20;
export const LA_READ_LEN = 8;
export const LA_STATUS_LEN = 80;
export const LA_BUF_LEN = 1_048_576;

export const LA_CLK_SOURCES = Object.freeze([0, 1, 2, 3]);
export const LA_CLK_EXTERNAL = 0;
export const LA_CLK_TIM4_PWM = 1;
export const LA_CLK_SW_TOGGLE = 2;
export const LA_CLK_GPDMA = 3;
export const LA_CLK_NAMES = Object.freeze({
  0: 'external',
  1: 'tim4',
  2: 'sw-toggle',
  3: 'gpdma-bsrr',
});

export const LA_FLAG_PATTERN = 1 << 0;
export const LA_FLAG_FALLING_EDGE = 1 << 1;
export const LA_CONFIG_FLAGS_ALLOWED = LA_FLAG_PATTERN | LA_FLAG_FALLING_EDGE;

export const LA_STATE = Object.freeze({
  IDLE: 0,
  BURST_RUNNING: 1,
  BURST_DONE: 2,
  STREAMING: 3,
  STREAM_STOPPED: 4,
  ERROR: 5,
});

export const LA_STATE_NAMES = Object.freeze({
  0: 'idle',
  1: 'burst_running',
  2: 'burst_done',
  3: 'streaming',
  4: 'stream_stopped',
  5: 'error',
});

export const LA_STAT_FLAGS = Object.freeze({
  COMPLETE: 1 << 0,
  TIMEOUT: 1 << 1,
  OVR: 1 << 2,
  DMA_ERR: 1 << 3,
  PATTERN: 1 << 4,
  SELF_CLOCK: 1 << 5,
  WIDTH16: 1 << 6,
});

export const LA_STATUS_FIELDS = Object.freeze([
  'state',
  'width',
  'clk_src',
  'sample_count_req',
  'samples_captured',
  'bytes_captured',
  'capture_cycles',
  'pssi_ovr_count',
  'dma_error_count',
  'stream_bytes_sent',
  'stream_chunks',
  'stream_dropped_bytes',
  'dma_ht_count',
  'dma_tc_count',
  'flags',
  'pattern_mask',
  'clk_actual_hz',
  'read_bytes_sent',
  'reserved0',
  'reserved1',
]);

/** Skylight Probe U5 M1.1 IF5 (Skylight Control) identity constants. */
export const SKYLIGHT_DEVICE = Object.freeze({
  vendorId: '1209',
  productId: '0001',
  interfaceGuid: '56ebf96a-6d25-4d98-9f08-b55f47d5ae1c',
  dapInterfaceGuid: 'cdb3b5ad-293b-4663-aa36-1aae46463776',
  interfaceNumber: 5,
  interfaceClass: 0xff,
  interfaceSubClass: 0,
  interfaceProtocol: 0,
  outEndpoint: 0x06,
  inEndpoint: 0x86,
  maxPacketSize: 512,
  profile: 'SkylightProbe_U5',
});

export const LOGIC_SERIAL_PATTERN = /^[0-9A-F]{24}$/;

/** DWT CYCCNT is 32-bit at (by documented assumption) 160 MHz. */
export const LOGIC_CORE_HZ = 160_000_000;
export const LOGIC_DWT_WRAP_CYCLES = 0xffff_ffff;
export const LOGIC_DWT_WRAP_SECONDS = LOGIC_DWT_WRAP_CYCLES / LOGIC_CORE_HZ;

/** Host audit detail whitelist: scalar configuration and integrity counters only. */
export const LOGIC_AUDIT_DETAIL_KEYS = Object.freeze([
  'logicCommand', 'action', 'outcome', 'executed', 'reason', 'status', 'firmwareStatus',
  'deviceRef', 'revision', 'leaseId', 'captureId', 'captureState', 'captureMode',
  'width', 'clkSrc', 'flags', 'sampleCount', 'clkParam', 'patternMask',
  'offset', 'len', 'limit', 'channelMask', 'cursor', 'truncated',
  'pssi_ovr_count', 'dma_error_count', 'stream_dropped_bytes', 'dma_ht_count', 'dma_tc_count',
  'statusFlags', 'read_bytes_sent', 'stream_bytes_sent', 'stream_chunks',
  'samples_captured', 'bytes_captured', 'capture_cycles', 'clk_actual_hz',
  'seqGaps', 'badFrames', 'badHeaderCrc', 'badMagic', 'badLength', 'shortFrames',
  'truncatedBytes', 'hostRingOverwritten', 'integrityOk', 'complete',
  'targetReset', 'com23Disabled',
]);

export const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function logicError(code, message, details = undefined, extra = undefined) {
  const error = { code, message };
  if (details !== null && typeof details === 'object') error.details = details;
  return {
    ok: false,
    error,
    ...(extra !== null && typeof extra === 'object' ? extra : {}),
  };
}

export function logicOk(value, extra = undefined) {
  return { ok: true, value, ...(extra !== null && typeof extra === 'object' ? extra : {}) };
}

/** Map firmware status u16 to a structured logic error. */
export function firmwareStatusError(opcode, status, bodyInfo = {}) {
  const statusName = SKY_STATUS_NAMES[status] ?? `UNKNOWN_${status}`;
  const name = Object.entries(SKY_OPCODES).find(([, value]) => value === opcode)?.[0] ?? `0x${Number(opcode).toString(16)}`;
  const reason = status === SKY_STATUS.BAD_REQUEST ? 'firmware-bad-request'
    : status === SKY_STATUS.UNSUPPORTED ? 'firmware-unsupported'
      : status === SKY_STATUS.BAD_STATE ? 'firmware-bad-state'
        : status === SKY_STATUS.TIMEOUT ? 'firmware-timeout'
          : status === SKY_STATUS.BUSY ? 'firmware-busy'
            : status === SKY_STATUS.OK ? 'firmware-ok'
              : 'firmware-status-unknown';
  const code = status === SKY_STATUS.TIMEOUT ? LOGIC_ERROR_CODES.TIMEOUT
    : status === SKY_STATUS.BUSY ? LOGIC_ERROR_CODES.BUSY
      : status === SKY_STATUS.BAD_STATE ? LOGIC_ERROR_CODES.STATE_UNKNOWN
        : status === SKY_STATUS.BAD_REQUEST ? LOGIC_ERROR_CODES.INVALID_ARGUMENT
          : status === SKY_STATUS.UNSUPPORTED ? LOGIC_ERROR_CODES.UNSUPPORTED
            : LOGIC_ERROR_CODES.PROTOCOL_ERROR;
  return logicError(code, `firmware rejected ${name} with status ${status} (${statusName})`, {
    reason,
    opcode,
    firmwareStatus: status,
    firmwareStatusName: statusName,
    ...bodyInfo,
  });
}
