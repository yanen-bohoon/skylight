/**
 * SKY1 control-plane and SKYL data-frame codec for the Skylight Probe U5 M1.1
 * logic analyzer (R2 PSSI engine).
 *
 * Pure byte-level codec: no I/O, no timers, no host services. All multi-byte
 * fields are little-endian. CRC32C is Castagnoli reflected (0x82F63B78),
 * init/final XOR 0xFFFFFFFF.
 */

import {
  LA_BUF_LEN,
  LA_CLK_GPDMA,
  LA_CLK_SW_TOGGLE,
  LA_CONFIG_FLAGS_ALLOWED,
  LA_CONFIG_LEN,
  LA_READ_LEN,
  LA_STAT_FLAGS,
  LA_STATUS_FIELDS,
  LA_STATUS_LEN,
  LA_WIDTH_16,
  LA_WIDTH_8,
  SKY_FLAG_HEADER_ONLY_CRC,
  SKY_HEADER_LEN,
  SKY_KIND_REQUEST,
  SKY_KIND_RESPONSE,
  SKY_MAGIC,
  SKY_MAX_CONTROL_PAYLOAD,
  SKY_OPCODES,
  SKY_STATUS,
  SKY_STATUS_NAMES,
  SKY_VERSION,
  SKYL_HEADER_LEN,
  SKYL_MAGIC,
  SKYL_MAX_PAYLOAD,
  logicOk,
} from './logic-contract.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return textEncoder.encode(value);
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength ?? value.length);
  return new Uint8Array(0);
}

export function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function startsWithAscii(bytes, ascii, offset = 0) {
  if (bytes.length - offset < ascii.length) return false;
  for (let index = 0; index < ascii.length; index += 1) {
    if (bytes[offset + index] !== ascii.charCodeAt(index)) return false;
  }
  return true;
}

/* ───────────────────────────── CRC32C ───────────────────────────── */

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? (0x82f63b78 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** Castagnoli CRC32C with reflected poly 0x82F63B78; "123456789" => 0xE3069283. */
export function crc32c(input) {
  const bytes = toBytes(input);
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = (CRC32C_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Firmware `frame_crc`: header with CRC field zeroed + payload unless header-only flag. */
export function sky1FrameCrc(header, payload = new Uint8Array(0), flags = 0) {
  const head = toBytes(header);
  const body = toBytes(payload);
  const zeroed = new Uint8Array(head);
  if (zeroed.length >= 32) zeroed.fill(0, 28, 32);
  const covered = (flags & SKY_FLAG_HEADER_ONLY_CRC) !== 0
    ? zeroed
    : new Uint8Array([...zeroed, ...body]);
  return crc32c(covered);
}

/* ───────────────────────────── SKY1 ───────────────────────────── */

function writeU16Le(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32Le(bytes, offset, value) {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
  bytes[offset + 3] = (value >>> 24) & 0xff;
}

function readU16Le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8)) >>> 0;
}

function readU32Le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function writeU64Le(bytes, offset, value) {
  let valueBig = BigInt(value);
  bytes[offset] = Number(valueBig & 0xffn);
  bytes[offset + 1] = Number((valueBig >> 8n) & 0xffn);
  bytes[offset + 2] = Number((valueBig >> 16n) & 0xffn);
  bytes[offset + 3] = Number((valueBig >> 24n) & 0xffn);
  bytes[offset + 4] = Number((valueBig >> 32n) & 0xffn);
  bytes[offset + 5] = Number((valueBig >> 40n) & 0xffn);
  bytes[offset + 6] = Number((valueBig >> 48n) & 0xffn);
  bytes[offset + 7] = Number((valueBig >> 56n) & 0xffn);
}

function readU64Le(bytes, offset) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + index]);
  }
  return value;
}

/**
 * Low-level SKY1 frame encoder (matches firmware `Header::encode` + `frame_crc`).
 * Host control requests always use flags=0 (R0 server rejects non-zero flags).
 */
export function encodeSky1Frame({
  opcode,
  seq = 0,
  payload = new Uint8Array(0),
  kind = SKY_KIND_REQUEST,
  flags = 0,
  streamId = 0,
  timestampUs = 0,
  version = SKY_VERSION,
  headerLen = SKY_HEADER_LEN,
} = {}) {
  const body = toBytes(payload);
  if (!Number.isInteger(opcode) || opcode < 0 || opcode > 0xffff) throw new RangeError('opcode must be u16');
  if (!Number.isInteger(kind) || (kind !== SKY_KIND_REQUEST && kind !== SKY_KIND_RESPONSE)) {
    throw new RangeError('kind must be 1 (request) or 2 (response)');
  }
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) throw new RangeError('flags must be u8');
  if (body.length > SKY_MAX_CONTROL_PAYLOAD) {
    throw new RangeError('SKY1 payload exceeds control payload limit');
  }
  const header = new Uint8Array(SKY_HEADER_LEN);
  header.set(textEncoder.encode(SKY_MAGIC), 0);
  header[4] = version;
  header[5] = headerLen;
  header[6] = kind;
  header[7] = flags;
  writeU16Le(header, 8, opcode);
  writeU16Le(header, 10, streamId);
  writeU32Le(header, 12, seq >>> 0);
  writeU32Le(header, 16, body.length);
  writeU64Le(header, 20, timestampUs);
  const crc = sky1FrameCrc(header, body, flags);
  writeU32Le(header, 28, crc);
  const frame = new Uint8Array(SKY_HEADER_LEN + body.length);
  frame.set(header, 0);
  frame.set(body, SKY_HEADER_LEN);
  return frame;
}

/** Host control request: flags/stream_id/timestamp strictly zero, payload <= 4096. */
export function buildSky1Request(opcode, seq, payload = new Uint8Array(0)) {
  const body = toBytes(payload);
  if (body.length > SKY_MAX_CONTROL_PAYLOAD) {
    throw new RangeError('control request payload exceeds 4096 bytes');
  }
  return encodeSky1Frame({
    opcode,
    seq: seq >>> 0,
    payload: body,
    kind: SKY_KIND_REQUEST,
    flags: 0,
    streamId: 0,
    timestampUs: 0,
  });
}

/** Build a R0 control response frame (used by tests/fakes): payload = status u16 + body. */
export function encodeSky1Response(opcode, seq, status, body = new Uint8Array(0)) {
  const rest = toBytes(body);
  const payload = new Uint8Array(2 + rest.length);
  writeU16Le(payload, 0, status);
  payload.set(rest, 2);
  return encodeSky1Frame({
    opcode,
    seq: seq >>> 0,
    payload,
    kind: SKY_KIND_RESPONSE,
    flags: 0,
    streamId: 0,
    timestampUs: 0,
  });
}

function frameError(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

/** Decode one complete SKY1 frame (response or request) with full-frame CRC validation. */
export function decodeSky1Frame(frameBytes, { kind = null } = {}) {
  const bytes = toBytes(frameBytes);
  if (bytes.length < SKY_HEADER_LEN) {
    return frameError('short-frame', 'SKY1 frame shorter than 32 bytes', { length: bytes.length });
  }
  if (!startsWithAscii(bytes, SKY_MAGIC)) return frameError('bad-magic', 'SKY1 magic mismatch');
  if (bytes[4] !== SKY_VERSION) return frameError('bad-version', `unsupported SKY1 version ${bytes[4]}`);
  if (bytes[5] !== SKY_HEADER_LEN) return frameError('bad-header-len', `header_len ${bytes[5]} != 32`);
  if (bytes[6] !== SKY_KIND_REQUEST && bytes[6] !== SKY_KIND_RESPONSE) {
    return frameError('bad-kind', `unknown SKY1 kind ${bytes[6]}`);
  }
  if (kind !== null && bytes[6] !== kind) {
    return frameError('kind-mismatch', `expected kind ${kind}, got ${bytes[6]}`);
  }
  if (bytes[7] !== 0) return frameError('bad-flags', `R0 control plane rejects non-zero flags (got ${bytes[7]})`);
  const opcode = readU16Le(bytes, 8);
  const streamId = readU16Le(bytes, 10);
  if (streamId !== 0) return frameError('bad-stream-id', `control plane requires stream_id 0 (got ${streamId})`);
  const seq = readU32Le(bytes, 12);
  const payloadLen = readU32Le(bytes, 16);
  if (payloadLen > SKY_MAX_CONTROL_PAYLOAD) {
    return frameError('bad-length', `payload_len ${payloadLen} exceeds 4096`, { payloadLen });
  }
  const total = SKY_HEADER_LEN + payloadLen;
  if (bytes.length !== total) {
    return frameError('length-mismatch', `frame length ${bytes.length} != 32 + ${payloadLen}`, { expected: total, actual: bytes.length });
  }
  const timestampUs = readU64Le(bytes, 20);
  if (timestampUs !== 0n) {
    return frameError('bad-timestamp', `control plane requires timestamp_us 0 (got ${timestampUs})`, { timestampUs: timestampUs.toString() });
  }
  const stored = readU32Le(bytes, 28);
  const payload = bytes.slice(SKY_HEADER_LEN, total);
  const computed = sky1FrameCrc(bytes.subarray(0, SKY_HEADER_LEN), payload, 0);
  if (stored !== computed) {
    return frameError('bad-crc', 'SKY1 full-frame CRC32C mismatch', { stored, computed });
  }
  return {
    ok: true,
    magic: SKY_MAGIC,
    version: SKY_VERSION,
    headerLen: SKY_HEADER_LEN,
    kind: bytes[6],
    flags: 0,
    opcode,
    streamId,
    seq,
    payloadLen,
    timestampUs,
    crc32c: stored,
    payload,
    frame: bytes.slice(0, total),
  };
}

/**
 * Decode a SKY1 control response: payload must start with status u16 LE.
 * Status codes 0..5 are preserved verbatim (unknown codes still surface).
 */
export function decodeSky1Response(frameBytes, expected = {}) {
  const decoded = decodeSky1Frame(frameBytes, { kind: SKY_KIND_RESPONSE });
  if (decoded.ok !== true) return decoded;
  if (decoded.payload.length < 2) {
    return frameError('missing-status', 'SKY1 response payload has no status u16');
  }
  const status = readU16Le(decoded.payload, 0);
  const body = decoded.payload.slice(2);
  if (expected.opcode !== undefined && decoded.opcode !== expected.opcode) {
    return frameError('opcode-mismatch', `response opcode ${decoded.opcode} != ${expected.opcode}`, {
      actual: decoded.opcode,
      expected: expected.opcode,
    });
  }
  if (expected.seq !== undefined && decoded.seq !== (expected.seq >>> 0)) {
    return frameError('seq-mismatch', `response seq ${decoded.seq} != ${expected.seq >>> 0}`, {
      actual: decoded.seq,
      expected: expected.seq >>> 0,
    });
  }
  return {
    ...decoded,
    status,
    statusName: SKY_STATUS_NAMES[status] ?? `UNKNOWN_${status}`,
    body,
  };
}

/* ─────────────────────── LA payload codecs ─────────────────────── */

/** Validate and normalize a host LA_CONFIG request (firmware hard constraints + host safety). */
export function validateLaConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, reason: 'config-not-object', message: 'config must be an object' };
  }
  const width = config.width;
  const clkSrc = config.clkSrc ?? config.clk_src;
  const flags = config.flags ?? 0;
  const sampleCount = config.sampleCount ?? config.sample_count;
  const clkParam = config.clkParam ?? config.clk_param ?? 0;
  const patternMask = config.patternMask ?? config.pattern_mask ?? 0;
  const reserved = config.reserved ?? 0;
  if (width !== LA_WIDTH_8 && width !== LA_WIDTH_16) {
    return { ok: false, reason: 'invalid-width', message: 'width must be 8 or 16' };
  }
  if (!Number.isInteger(clkSrc) || clkSrc < 0 || clkSrc > 3) {
    return { ok: false, reason: 'invalid-clk-src', message: 'clkSrc must be an integer 0..3' };
  }
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff || (flags & ~LA_CONFIG_FLAGS_ALLOWED) !== 0) {
    return { ok: false, reason: 'invalid-flags', message: 'flags may only set pattern (bit0) and falling_edge (bit1)' };
  }
  if (!Number.isSafeInteger(sampleCount) || sampleCount < 0) {
    return { ok: false, reason: 'invalid-sample-count', message: 'sampleCount must be a non-negative integer' };
  }
  if (sampleCount === 0) return { ok: false, reason: 'sample-count-zero', message: 'sampleCount must be > 0' };
  if (width === LA_WIDTH_16 && sampleCount % 2 !== 0) {
    return { ok: false, reason: 'invalid-sample-count', message: '16-bit sampleCount must be even' };
  }
  if (!Number.isSafeInteger(clkParam) || clkParam < 0 || clkParam > 0xffffffff) {
    return { ok: false, reason: 'invalid-clk-param', message: 'clkParam must be a u32' };
  }
  if (!Number.isSafeInteger(patternMask) || patternMask < 0 || patternMask > (width === LA_WIDTH_16 ? 0xffff : 0xff)) {
    return { ok: false, reason: 'invalid-pattern-mask', message: `patternMask must fit width ${width}` };
  }
  if (reserved !== 0) {
    return { ok: false, reason: 'reserved-nonzero', message: 'reserved must be 0 on the host side' };
  }
  const bytes = width === LA_WIDTH_8 ? sampleCount : sampleCount * 2;
  if (bytes <= 0 || bytes > LA_BUF_LEN) {
    return { ok: false, reason: 'capture-too-large', message: `capture bytes ${bytes} outside 1..${LA_BUF_LEN}` };
  }
  if (bytes % 4 !== 0) {
    return { ok: false, reason: 'capture-not-word-aligned', message: `capture bytes ${bytes} must be 4-byte aligned` };
  }
  return {
    ok: true,
    config: {
      width,
      clkSrc,
      flags,
      pad: 0,
      sampleCount,
      clkParam,
      patternMask,
      reserved: 0,
      bytes,
    },
  };
}

export function encodeLaConfig(config) {
  const checked = validateLaConfig(config);
  if (checked.ok !== true) throw new RangeError(`invalid LA_CONFIG: ${checked.reason}`);
  const { width, clkSrc, flags, sampleCount, clkParam, patternMask } = checked.config;
  const out = new Uint8Array(LA_CONFIG_LEN);
  out[0] = width;
  out[1] = clkSrc;
  out[2] = flags;
  out[3] = 0; // pad
  writeU32Le(out, 4, sampleCount);
  writeU32Le(out, 8, clkParam);
  writeU32Le(out, 12, patternMask);
  writeU32Le(out, 16, 0); // reserved always 0 from host
  return out;
}

export function decodeLaConfig(payload) {
  const bytes = toBytes(payload);
  if (bytes.length !== LA_CONFIG_LEN) return null;
  return {
    width: bytes[0],
    clkSrc: bytes[1],
    clk_src: bytes[1],
    flags: bytes[2],
    pad: bytes[3],
    sampleCount: readU32Le(bytes, 4),
    sample_count: readU32Le(bytes, 4),
    clkParam: readU32Le(bytes, 8),
    clk_param: readU32Le(bytes, 8),
    patternMask: readU32Le(bytes, 12),
    pattern_mask: readU32Le(bytes, 12),
    reserved: readU32Le(bytes, 16),
  };
}

export function encodeLaReadBurst(offset, len) {
  if (!Number.isInteger(offset) || !Number.isInteger(len) || offset < 0 || len < 0
    || offset > 0xffffffff || len > 0xffffffff) {
    throw new RangeError('READ_BURST offset/len must be u32');
  }
  const out = new Uint8Array(LA_READ_LEN);
  writeU32Le(out, 0, offset);
  writeU32Le(out, 4, len);
  return out;
}

export function decodeLaReadBurst(payload) {
  const bytes = toBytes(payload);
  if (bytes.length !== LA_READ_LEN) return null;
  return { offset: readU32Le(bytes, 0), len: readU32Le(bytes, 4) };
}

/** Firmware `LaReadBurst::validate()`: len>0, offset<1MiB, len<=1MiB, offset+len<=1MiB. */
export function validateReadBurst({ offset, len } = {}) {
  if (!Number.isInteger(offset) || !Number.isInteger(len)) return { ok: false, reason: 'invalid-type' };
  if (len === 0) return { ok: false, reason: 'len-zero' };
  if (offset < 0 || offset >= LA_BUF_LEN) return { ok: false, reason: 'offset-out-of-range' };
  if (len < 0 || len > LA_BUF_LEN) return { ok: false, reason: 'len-out-of-range' };
  if (offset + len > LA_BUF_LEN) return { ok: false, reason: 'range-out-of-bounds' };
  return { ok: true };
}

/** Host adapter read rule: firmware bounds + 16-bit even byte alignment. */
export function validateReadBurstHost({ offset, len, width } = {}) {
  const base = validateReadBurst({ offset, len });
  if (base.ok !== true) return base;
  if (width === LA_WIDTH_16 && (offset % 2 !== 0 || len % 2 !== 0)) {
    return { ok: false, reason: 'unaligned-16bit' };
  }
  return { ok: true };
}

/**
 * Firmware semantics of READ_BURST reply:
 * - status OK: body [total u32, reserved u32]; total = min(len, captured-offset);
 *   len beyond captured-offset is a truncated success, not an error.
 * - offset >= captured or len == 0 => BAD_REQUEST with empty body.
 */
export function classifyReadBurstResult({ status, body, offset, len, capturedBytes }) {
  if (status === SKY_STATUS.BAD_REQUEST) {
    return { ok: false, reason: offset >= capturedBytes ? 'offset-past-captured' : 'bad-request' };
  }
  if (status !== SKY_STATUS.OK) return { ok: false, reason: `status-${status}` };
  const bytes = toBytes(body);
  if (bytes.length < 8) return { ok: false, reason: 'short-read-body' };
  const total = readU32Le(bytes, 0);
  const reserved = readU32Le(bytes, 4);
  if (offset >= capturedBytes) return { ok: false, reason: 'offset-past-captured' };
  const available = capturedBytes - offset;
  const expectedTotal = Math.min(len, available);
  if (total !== expectedTotal) {
    return { ok: false, reason: 'total-mismatch', total, expectedTotal };
  }
  return {
    ok: true,
    total,
    reserved,
    truncated: total < len,
    truncatedBytes: len - total,
  };
}

export function encodeLaStatus(status = {}) {
  const out = new Uint8Array(LA_STATUS_LEN);
  for (let index = 0; index < LA_STATUS_FIELDS.length; index += 1) {
    const field = LA_STATUS_FIELDS[index];
    const value = field === 'clk_src' ? (status[field] ?? status.clkSrc ?? 0)
      : field === 'sample_count_req' ? (status[field] ?? status.sampleCountReq ?? 0)
        : (status[field] ?? 0);
    writeU32Le(out, index * 4, Number(value) >>> 0);
  }
  return out;
}

export function decodeLaStatus(body) {
  const bytes = toBytes(body);
  if (bytes.length !== LA_STATUS_LEN) return null;
  const status = {};
  for (let index = 0; index < LA_STATUS_FIELDS.length; index += 1) {
    status[LA_STATUS_FIELDS[index]] = readU32Le(bytes, index * 4);
  }
  return status;
}

/** HELLO/CAPABILITIES 20-byte body: 4 version bytes + 4 u32 fields. */
export function decodeHelloCaps(body) {
  const bytes = toBytes(body);
  if (bytes.length !== 20) return null;
  return {
    firmwareVersion: [bytes[0], bytes[1], bytes[2], bytes[3]],
    fwVersion: `${bytes[0]}.${bytes[1]}.${bytes[2]}`,
    features: readU32Le(bytes, 4),
    maxControlPayload: readU32Le(bytes, 8),
    maxStreamPayload: readU32Le(bytes, 12),
    timestampTick: readU32Le(bytes, 16),
  };
}

/** Control STATUS 16-byte body: accepted/invalid/crc_errors/timeout counters. */
export function decodeControlStatus(body) {
  const bytes = toBytes(body);
  if (bytes.length !== 16) return null;
  return {
    accepted: readU32Le(bytes, 0),
    invalid: readU32Le(bytes, 4),
    crcErrors: readU32Le(bytes, 8),
    timeout: readU32Le(bytes, 12),
  };
}

export function decodeStartResponseBody(opcode, status, body) {
  const bytes = toBytes(body);
  const isStatusOpcode = opcode === SKY_OPCODES.LA_START_BURST
    || opcode === SKY_OPCODES.LA_START_STREAM
    || opcode === SKY_OPCODES.LA_STOP
    || opcode === SKY_OPCODES.LA_STATUS;
  if (isStatusOpcode) {
    // START_BURST / START_STREAM / STOP failures may still carry 80B LaStatus.
    const decoded = bytes.length === LA_STATUS_LEN ? decodeLaStatus(bytes) : null;
    return {
      ok: true,
      status,
      statusName: SKY_STATUS_NAMES[status] ?? `UNKNOWN_${status}`,
      laStatus: decoded,
      bodyLength: bytes.length,
    };
  }
  return {
    ok: true,
    status,
    statusName: SKY_STATUS_NAMES[status] ?? `UNKNOWN_${status}`,
    body,
    bodyLength: bytes.length,
  };
}

/* ───────────────────────────── SKYL ───────────────────────────── */

export function encodeSkylFrame(seq, payload = new Uint8Array(0)) {
  const body = toBytes(payload);
  if (body.length > SKYL_MAX_PAYLOAD) throw new RangeError(`SKYL payload ${body.length} > 500`);
  const frame = new Uint8Array(SKYL_HEADER_LEN + body.length);
  frame.set(textEncoder.encode(SKYL_MAGIC), 0);
  writeU16Le(frame, 4, seq & 0xffff);
  writeU16Le(frame, 6, body.length);
  const crc = crc32c(frame.subarray(0, 8));
  writeU32Le(frame, 8, crc);
  frame.set(body, SKYL_HEADER_LEN);
  return frame;
}

export function decodeSkylFrame(frameBytes) {
  const bytes = toBytes(frameBytes);
  if (bytes.length < SKYL_HEADER_LEN) {
    return frameError('short-frame', 'SKYL frame shorter than 12 bytes', { length: bytes.length });
  }
  if (!startsWithAscii(bytes, SKYL_MAGIC)) return frameError('bad-magic', 'SKYL magic mismatch');
  const seq = readU16Le(bytes, 4);
  const payloadLen = readU16Le(bytes, 6);
  if (payloadLen > SKYL_MAX_PAYLOAD) {
    return frameError('bad-length', `SKYL payloadLen ${payloadLen} > 500`, { payloadLen });
  }
  if (bytes.length !== SKYL_HEADER_LEN + payloadLen) {
    return frameError('length-mismatch', `SKYL length ${bytes.length} != 12 + ${payloadLen}`, {
      expected: SKYL_HEADER_LEN + payloadLen,
      actual: bytes.length,
    });
  }
  const stored = readU32Le(bytes, 8);
  const computed = crc32c(bytes.subarray(0, 8));
  if (stored !== computed) {
    return frameError('bad-header-crc', 'SKYL header CRC32C mismatch', { stored, computed });
  }
  const payload = bytes.slice(SKYL_HEADER_LEN, SKYL_HEADER_LEN + payloadLen);
  return {
    ok: true,
    seq,
    payloadLen,
    payload,
    // Explicit protocol fact: CRC32C covers header bytes 0..8 only; payload has no
    // software CRC and relies on USB transport integrity.
    headerCrc: stored,
    payloadProtectedBySoftwareCrc: false,
  };
}

/* ─────────────────────── mixed stream parser ─────────────────────── */

const MAGIC_SKYL = textEncoder.encode(SKYL_MAGIC);
const MAGIC_SKY1 = textEncoder.encode(SKY_MAGIC);

function isMagicPrefix(bytes, start, magic) {
  const remaining = bytes.length - start;
  if (remaining >= 4) return bytesEqual(bytes.subarray(start, start + 4), magic);
  if (remaining === 0) return false;
  for (let index = 0; index < remaining; index += 1) {
    if (bytes[start + index] !== magic[index]) return false;
  }
  return true;
}

function findNextMagic(bytes) {
  for (let index = 0; index <= bytes.length - 1; index += 1) {
    if (bytes.length - index >= 4) {
      if (startsWithAscii(bytes, SKYL_MAGIC, index)) return { index, kind: 'skyl' };
      if (startsWithAscii(bytes, SKY_MAGIC, index)) return { index, kind: 'sky1' };
      continue;
    }
    if (isMagicPrefix(bytes, index, MAGIC_SKYL)) return { index, kind: 'partial' };
    if (isMagicPrefix(bytes, index, MAGIC_SKY1)) return { index, kind: 'partial' };
  }
  return null;
}

/**
 * Incremental mixed SKY1/SKYL stream parser with strict bad-frame isolation and
 * magic resynchronization from one byte after the current magic.
 *
 * Every discarded byte segment is counted by cause and never emitted as a
 * sample or a control response:
 *   badMagic, badLength, badHeaderCrc, shortFrames (badFrames = sum)
 */
export class LogicStreamParser {
  #buffer = new Uint8Array(0);
  #attributing = false;
  #counters = {
    badMagic: 0,
    badLength: 0,
    badHeaderCrc: 0,
    shortFrames: 0,
    badMagicBytes: 0,
    // Resynchronization actions (discarded magic byte or skipped bad-magic
    // prefix). Kept outside badFrames so integrity accounting is unchanged.
    resyncs: 0,
  };

  get counters() {
    return {
      ...this.#counters,
      badFrames: this.#counters.badMagic + this.#counters.badLength
        + this.#counters.badHeaderCrc + this.#counters.shortFrames,
    };
  }

  resetCounters() {
    this.#attributing = false;
    this.#counters = {
      badMagic: 0,
      badLength: 0,
      badHeaderCrc: 0,
      shortFrames: 0,
      badMagicBytes: 0,
      resyncs: 0,
    };
  }

  reset() {
    this.#attributing = false;
    this.#buffer = new Uint8Array(0);
  }

  #discard(count) {
    if (count <= 0) return;
    this.#buffer = this.#buffer.slice(count);
  }

  #discardMagicByte() {
    this.#attributing = true;
    this.#counters.resyncs += 1;
    this.#discard(1);
  }

  #emitFrames(events, flushing) {
    while (this.#buffer.length > 0) {
      const found = findNextMagic(this.#buffer);
      if (found === null) {
        if (flushing && this.#buffer.length > 0) {
          // Trailing bytes that never formed a magic are discarded as bad magic.
          if (!this.#attributing) {
            this.#counters.badMagic += 1;
            this.#counters.badMagicBytes += this.#buffer.length;
            this.#counters.resyncs += 1;
          }
          this.#buffer = new Uint8Array(0);
        } else {
          // Keep the last 3 bytes: they may be the prefix of a magic split across reads.
          if (this.#buffer.length > 3) {
            const drop = this.#buffer.length - 3;
            if (!this.#attributing) {
              this.#counters.badMagic += 1;
              this.#counters.badMagicBytes += drop;
              this.#counters.resyncs += 1;
            }
            this.#buffer = this.#buffer.slice(drop);
          }
          // Preserve partial prefixes of either magic at the tail; if the tail is
          // not a prefix, drop it now (counted as bad magic) to keep resync exact.
          let keep = 0;
          for (let suffix = Math.min(3, this.#buffer.length); suffix >= 1; suffix -= 1) {
            const start = this.#buffer.length - suffix;
            if (isMagicPrefix(this.#buffer, start, MAGIC_SKYL) || isMagicPrefix(this.#buffer, start, MAGIC_SKY1)) {
              keep = suffix;
              break;
            }
          }
          if (keep < this.#buffer.length) {
            const drop = this.#buffer.length - keep;
            if (!this.#attributing) {
              this.#counters.badMagic += 1;
              this.#counters.badMagicBytes += drop;
              this.#counters.resyncs += 1;
            }
            this.#buffer = this.#buffer.slice(drop);
          }
        }
        break;
      }
      if (found.kind === 'partial') {
        if (!flushing) break;
        // A dangling 1..3 byte magic prefix never became a header. Count the
        // preceding junk as bad magic and the incomplete prefix as a short frame
        // with resync, so nothing stays pending after flush().
        if (found.index > 0) {
          if (!this.#attributing) {
            this.#counters.badMagic += 1;
            this.#counters.badMagicBytes += found.index;
            this.#counters.resyncs += 1;
          }
          this.#discard(found.index);
        }
        if (this.#buffer.length > 0) {
          this.#counters.shortFrames += 1;
          this.#counters.resyncs += 1;
          this.#buffer = new Uint8Array(0);
        }
        this.#attributing = false;
        break;
      }
      if (found.index > 0) {
        if (!this.#attributing) {
          this.#counters.badMagic += 1;
          this.#counters.badMagicBytes += found.index;
          this.#counters.resyncs += 1;
        }
        this.#discard(found.index);
        this.#attributing = false;
      }
      if (found.kind === 'skyl') {
        if (this.#buffer.length < SKYL_HEADER_LEN) {
          if (flushing) {
            this.#counters.shortFrames += 1;
            this.#discardMagicByte();
            continue;
          }
          break;
        }
        const payloadLen = readU16Le(this.#buffer, 6);
        if (payloadLen > SKYL_MAX_PAYLOAD) {
          this.#counters.badLength += 1;
          this.#discardMagicByte();
          continue;
        }
        const total = SKYL_HEADER_LEN + payloadLen;
        if (this.#buffer.length < total) {
          if (flushing) {
            this.#counters.shortFrames += 1;
            this.#discardMagicByte();
            continue;
          }
          break;
        }
        const stored = readU32Le(this.#buffer, 8);
        const computed = crc32c(this.#buffer.subarray(0, 8));
        if (stored !== computed) {
          this.#counters.badHeaderCrc += 1;
          this.#discardMagicByte();
          continue;
        }
        const frame = this.#buffer.slice(0, total);
        const decoded = decodeSkylFrame(frame);
        this.#discard(total);
        this.#attributing = false;
        events.push({
          type: 'skyl',
          ...decoded,
          frame,
          // Snapshot at emit time so the session can attribute discarded
          // frames/resyncs to the exact payload boundary that follows them.
          parserCounters: this.counters,
        });
        continue;
      }
      // SKY1 control frame
      if (this.#buffer.length < SKY_HEADER_LEN) {
        if (flushing) {
          this.#counters.shortFrames += 1;
          this.#discardMagicByte();
          continue;
        }
        break;
      }
      const payloadLen = readU32Le(this.#buffer, 16);
      if (payloadLen > SKY_MAX_CONTROL_PAYLOAD) {
        this.#counters.badLength += 1;
        this.#discardMagicByte();
        continue;
      }
      const total = SKY_HEADER_LEN + payloadLen;
      if (this.#buffer.length < total) {
        if (flushing) {
          this.#counters.shortFrames += 1;
          this.#discardMagicByte();
          continue;
        }
        break;
      }
      const frame = this.#buffer.slice(0, total);
      const decoded = decodeSky1Frame(frame);
      if (decoded.ok !== true) {
        // Structural header faults (version/header_len/kind/flags/stream_id) are
        // bad length; CRC mismatches are badHeaderCrc. Emit as a reserved-kind
        // mismatch when the frame is a request (e.g. echoed bytes), not response.
        if (decoded.reason === 'bad-crc') this.#counters.badHeaderCrc += 1;
        else if (decoded.reason === 'kind-mismatch') this.#counters.badLength += 1;
        else this.#counters.badLength += 1;
        this.#discardMagicByte();
        continue;
      }
      this.#discard(total);
      this.#attributing = false;
      events.push({
        type: 'sky1',
        ...decoded,
        frame,
      });
    }
  }

  /**
   * Feed a chunk; returns emitted valid frames in order.
   * @param {Uint8Array|Buffer|Array<number>} chunk
   * @param {{ flush?: boolean }} [options]
   */
  feed(chunk, options = {}) {
    const bytes = toBytes(chunk);
    const flushing = options.flush === true;
    if (bytes.length > 0) {
      const merged = new Uint8Array(this.#buffer.length + bytes.length);
      merged.set(this.#buffer, 0);
      merged.set(bytes, this.#buffer.length);
      this.#buffer = merged;
    }
    const events = [];
    this.#emitFrames(events, flushing);
    return events;
  }

  /** Finalize the current buffer: incomplete frames become short-frame counts. */
  flush() {
    return this.feed(new Uint8Array(0), { flush: true });
  }

  get pendingBytes() {
    return this.#buffer.length;
  }
}

/** u16 SKYL seq continuity tracker: only adjacent (prev+1)&0xffff is accepted. */
export function createSeqTracker() {
  let prev = null;
  let gaps = 0;
  let gapFrames = 0;
  let ambiguousCount = 0;
  const gapEvents = [];
  const classificationCounts = {
    duplicate: 0,
    'out-of-order': 0,
    'forward-jump': 0,
    'wrap-ambiguous': 0,
  };
  return {
    observe(seq) {
      const value = seq & 0xffff;
      if (prev === null) {
        prev = value;
        return { first: true, gap: false, delta: 0, seq: value };
      }
      const expected = (prev + 1) & 0xffff;
      if (value === expected) {
        prev = value;
        return { first: false, gap: false, delta: 0, seq: value };
      }
      // Legacy u16 forward delta is kept only on event.legacyGapFrames for
      // compatibility; gapFrames counts definite forward-jump missing frames.
      const delta = (value - expected) & 0xffff;
      // Circular distance on the u16 sequence space decides the classification:
      // a smaller forward distance is a definite forward jump; a smaller backward
      // distance is out-of-order but could also be a nearly-full forward wrap.
      const forwardAdvance = (value - prev) & 0xffff;
      const backwardAdvance = (prev - value) & 0xffff;
      let classification;
      let missingFrames = null;
      let wrapAmbiguous = false;
      let ambiguity = null;
      if (forwardAdvance === 0) {
        classification = 'duplicate';
        wrapAmbiguous = true;
        ambiguity = 'same u16 sequence repeated: duplicate/retransmit (no new frame) or a full 65536-frame wrap cannot be distinguished; legacy forward delta is not a definite missing count';
      } else if (forwardAdvance === backwardAdvance) {
        classification = 'wrap-ambiguous';
        wrapAmbiguous = true;
        ambiguity = 'opposite directions around the u16 sequence space are equidistant; whether the transmitter wrapped or reordered is ambiguous';
      } else if (forwardAdvance < backwardAdvance) {
        classification = 'forward-jump';
        missingFrames = delta;
      } else {
        classification = 'out-of-order';
        wrapAmbiguous = true;
        ambiguity = 'sequence moved backward: delayed/out-of-order frame, or a forward jump across the u16 wrap with a legacy delta that is not a definite missing count';
      }
      const ambiguous = wrapAmbiguous === true;
      const missingFramesDefinite = classification === 'forward-jump';
      gaps += 1;
      // Only a definite forward jump has a known missing-frame count. Duplicate,
      // out-of-order and wrap-ambiguous gaps are not definite missing frames and
      // contribute 0 instead of the misleading legacy u16 forward delta.
      if (missingFramesDefinite) gapFrames += missingFrames;
      classificationCounts[classification] += 1;
      if (ambiguous) ambiguousCount += 1;
      const event = {
        type: 'seq-gap',
        previousSeq: prev,
        seq: value,
        expectedSeq: expected,
        classification,
        missingFrames,
        missingFramesDefinite,
        wrapAmbiguous,
        ambiguous,
        ambiguity,
        legacyGapFrames: delta,
        legacyGapFramesMeaning: 'legacy u16 forward delta; not a definite missing-frame count unless classification is forward-jump',
        forwardAdvanceFrames: forwardAdvance,
        backwardAdvanceFrames: backwardAdvance,
      };
      gapEvents.push(event);
      prev = value;
      return {
        first: false,
        gap: true,
        delta,
        seq: value,
        classification,
        missingFrames,
        wrapAmbiguous,
        ambiguous,
        event,
      };
    },
    reset() {
      prev = null;
    },
    stats() {
      const events = gapEvents.slice(-64);
      return {
        seqGaps: gaps,
        gapFrames,
        prevSeq: prev,
        events,
        classificationCounts: { ...classificationCounts },
        classifications: { ...classificationCounts },
        ambiguousCount,
        sequence: {
          seqGaps: gaps,
          gapFrames,
          prevSeq: prev,
          classificationCounts: { ...classificationCounts },
          ambiguousCount,
          events,
          note: 'gapFrames counts only definite missing frames from forward-jump seq gaps; duplicate/out-of-order/wrap-ambiguous gaps contribute 0. event.legacyGapFrames keeps the legacy u16 forward delta for compatibility and is not a definite missing-frame count',
        },
      };
    },
  };
}

export const LOGIC_CODEC_EXPORTS = Object.freeze({
  crc32c,
  encodeSky1Frame,
  buildSky1Request,
  encodeSky1Response,
  decodeSky1Frame,
  decodeSky1Response,
  validateLaConfig,
  encodeLaConfig,
  decodeLaConfig,
  encodeLaReadBurst,
  decodeLaReadBurst,
  validateReadBurst,
  validateReadBurstHost,
  classifyReadBurstResult,
  encodeLaStatus,
  decodeLaStatus,
  decodeHelloCaps,
  decodeControlStatus,
  decodeStartResponseBody,
  encodeSkylFrame,
  decodeSkylFrame,
  LogicStreamParser,
  createSeqTracker,
});

// Keep unused helper imports referenced for tree-shaking/lint clarity.
void LA_CLK_GPDMA;
void LA_CLK_SW_TOGGLE;
void LA_STAT_FLAGS;
void logicOk;
void SKY_OPCODES;
