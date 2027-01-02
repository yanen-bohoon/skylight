/**
 * PA-EMK850+ wire codec: frame synchronization, bounded validation, sample
 * decoding and whitelisted command encoding.
 *
 * Framing (measured, protocol v10): `ED FD <LEN> <ID> <DATA...> <00>` where LEN
 * counts ID + DATA + tail. The tail byte is fixed 0x00; a non-zero tail is a
 * whole-frame rejection (never salvaged or silently repaired).
 *
 * This module owns every EMK-specific constant and ratio. Generic session,
 * stream and contract modules never import protocol bytes from here directly;
 * they bind through the adapter profile.
 */

import { POWER_ERROR_CODES, POWER_FILTER_REASONS, powerError } from './power-contract.js';

export const EMK850_SYNC = Object.freeze([0xED, 0xFD]);
export const EMK850_MAX_FRAME_BYTES = 64;
export const EMK850_MIN_LEN = 2;
// Total frame = 3 + LEN <= 64.
export const EMK850_MAX_LEN = EMK850_MAX_FRAME_BYTES - 3;
export const EMK850_MAX_SAMPLES_PER_FRAME = 14;

/** Command ids the adapter may ever put on the wire. */
export const EMK850_COMMAND_IDS = Object.freeze({
  VERSION_QUERY: 0x10,
  VERSION_RESPONSE: 0x11,
  CURRENT_STREAM: 0x62,
  VOLTAGE_STREAM: 0x63,
  PAUSE: 0x70,
  RESUME: 0x71,
  ONE_KEY_START: 0x73,
  STOP_OUTPUT: 0x5F,
  SET_RATE: 0xF5,
  VOLTAGE_UPLOAD_ENABLE: 0xF7,
  VOLTAGE_UPLOAD_DISABLE: 0xF8,
});

/** Never sent by this adapter (dangerous, unverified or firmware-gated). */
export const EMK850_FORBIDDEN_COMMAND_IDS = Object.freeze([
  0x60, 0x61, 0x64, 0x6A, 0xF9, 0xFA, 0xFB, 0xFC,
]);

export const EMK850_ACK_IDS = Object.freeze(new Set([
  EMK850_COMMAND_IDS.PAUSE,
  EMK850_COMMAND_IDS.RESUME,
  EMK850_COMMAND_IDS.ONE_KEY_START,
  EMK850_COMMAND_IDS.STOP_OUTPUT,
  EMK850_COMMAND_IDS.SET_RATE,
  EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_ENABLE,
  EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_DISABLE,
]));

const STREAM_IDS = new Set([
  EMK850_COMMAND_IDS.CURRENT_STREAM,
  EMK850_COMMAND_IDS.VOLTAGE_STREAM,
]);

export const EMK850_RATIOS = Object.freeze({
  // Telemetry decoding scales (raw / scale -> engineering unit).
  CURRENT_SCALE: 100000, // mA (10 nA / LSB)
  VOLTAGE_SCALE: 100, // V (10 mV / LSB) for precision 0
  // Output setting encoding scale (raw / scale -> V); deliberately separate.
  SET_VOLTAGE_SCALE: 10, // precision 0, 0.1 V / LSB
});

/** True when `bytes` carry a legal byte value array. */
function bytesOf(input) {
  if (input instanceof Uint8Array) return Array.from(input);
  if (Array.isArray(input)) return input.map((value) => value & 0xFF);
  throw new TypeError('codec expects bytes (Uint8Array or array)');
}

/**
 * Incremental frame decoder with strict validation before sample expansion.
 *
 * Chunk boundaries are arbitrary (every single-byte boundary is equivalent);
 * bytes that cannot start a valid frame are counted as dirty garbage and
 * discarded, and parsing resynchronizes at the next ED FD sync point.
 */
export function createEmk850Decoder({
  maxSamplesPerFrame = EMK850_MAX_SAMPLES_PER_FRAME,
  maxFrameBytes = EMK850_MAX_FRAME_BYTES,
  maxPendingBytes = 4096,
} = {}) {
  if (!Number.isInteger(maxSamplesPerFrame) || maxSamplesPerFrame < 1) {
    throw new TypeError('maxSamplesPerFrame must be a positive integer');
  }
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes < 6) {
    throw new TypeError('maxFrameBytes must be an integer >= 6');
  }
  const maxLen = Math.min(EMK850_MAX_LEN, maxFrameBytes - 3);
  let buffer = [];
  let dirtyRunOpen = false;

  const stats = {
    frames: 0,
    versionFrames: 0,
    sampleFrames: 0,
    ackFrames: 0,
    samples: 0,
    badLength: 0,
    badType: 0,
    badTail: 0,
    dirtyPackets: 0,
    discardedBytes: 0,
    zeroVoltageGlitch: 0,
    incomplete: 0,
    rejects: Object.fromEntries(POWER_FILTER_REASONS.map((reason) => [reason, 0])),
  };

  function reject(reason) {
    stats.rejects[reason] = (stats.rejects[reason] ?? 0) + 1;
  }

  function noteDirty(count) {
    if (count <= 0) return;
    stats.discardedBytes += count;
    // One run can span many pushes until the next ED FD or end of stream.
    if (dirtyRunOpen) return;
    dirtyRunOpen = true;
    stats.dirtyPackets += 1;
    reject('dirty-packet');
  }

  function findSync(from = 0) {
    for (let index = from; index + 1 < buffer.length; index += 1) {
      if (buffer[index] === 0xED && buffer[index + 1] === 0xFD) return index;
    }
    return -1;
  }

  function decodePayload(frame, id, total) {
    const payload = frame.slice(4, total - 1);
    if (id === EMK850_COMMAND_IDS.VERSION_RESPONSE) {
      const trimmed = [...payload];
      while (trimmed.length > 0 && trimmed.at(-1) === 0) trimmed.pop();
      const printable = trimmed.length > 0 && trimmed.every((value) => value >= 0x20 && value <= 0x7E);
      return {
        kind: 'version',
        id,
        len: total - 3,
        version: printable ? String.fromCharCode(...trimmed) : null,
        malformedVersion: !printable,
        rawPayload: payload,
      };
    }
    if (STREAM_IDS.has(id)) {
      const count = payload.length / 4;
      const samples = [];
      for (let index = 0; index < count; index += 1) {
        const offset = index * 4;
        // Little-endian signed int32 (default format; 0x6A float mode is never exposed).
        const unsigned = (payload[offset]
          | (payload[offset + 1] << 8)
          | (payload[offset + 2] << 16)
          | (payload[offset + 3] << 24)) >>> 0;
        const signed = unsigned > 0x7FFFFFFF ? unsigned - 0x100000000 : unsigned;
        samples.push(signed);
      }
      return {
        kind: id === EMK850_COMMAND_IDS.CURRENT_STREAM ? 'current' : 'voltage',
        id,
        len: total - 3,
        samples,
        rawPayload: payload,
      };
    }
    // ACK frames (len 3: ID + status + tail).
    return {
      kind: 'ack',
      id,
      len: total - 3,
      status: payload[0],
      rawPayload: payload,
    };
  }

  function drain() {
    const frames = [];
    for (;;) {
      if (buffer.length === 0) break;
      const sync = findSync(0);
      if (sync < 0) {
        // Keep a trailing ED: it may be the first byte of a split sync word.
        if (buffer[buffer.length - 1] === 0xED) {
          const discard = buffer.length - 1;
          if (discard > 0) {
            noteDirty(discard);
            buffer = buffer.slice(discard);
          }
        } else {
          noteDirty(buffer.length);
          buffer = [];
        }
        break;
      }
      if (sync > 0) {
        noteDirty(sync);
        buffer = buffer.slice(sync);
      }
      dirtyRunOpen = false;
      if (buffer.length < 3) break;
      const len = buffer[2];
      if (len < EMK850_MIN_LEN || len > maxLen) {
        stats.badLength += 1;
        reject('bad-length');
        // Not a plausible frame; drop one byte and resynchronize at next ED FD.
        buffer = buffer.slice(1);
        continue;
      }
      const total = 3 + len;
      if (buffer.length < total) break;
      const frame = buffer.slice(0, total);
      const id = frame[3];
      const tail = frame[total - 1];
      const payloadLen = len - 2;

      let typeProblem = null;
      if (id === EMK850_COMMAND_IDS.VERSION_RESPONSE) {
        if (payloadLen < 1) typeProblem = 'bad-length';
      } else if (STREAM_IDS.has(id)) {
        if (payloadLen < 4 || payloadLen % 4 !== 0 || payloadLen / 4 > maxSamplesPerFrame) {
          typeProblem = 'bad-length';
        }
      } else if (EMK850_ACK_IDS.has(id)) {
        if (payloadLen !== 1) typeProblem = 'bad-length';
      } else {
        typeProblem = 'bad-type';
      }
      if (typeProblem !== null) {
        if (typeProblem === 'bad-length') {
          stats.badLength += 1;
          reject('bad-length');
        } else {
          stats.badType += 1;
          reject('bad-type');
        }
        buffer = buffer.slice(total);
        continue;
      }
      if (tail !== 0x00) {
        const payload = frame.slice(4, total - 1);
        const allZero = STREAM_IDS.has(id) && payload.every((value) => value === 0);
        if (id === EMK850_COMMAND_IDS.VOLTAGE_STREAM && allZero) {
          // Confirmed combo: 0.00 V frame with non-zero tail. Only this exact
          // combination is filtered as a zero-voltage glitch; a legal 0.00 V
          // frame with tail 0x00 below is kept.
          stats.zeroVoltageGlitch += 1;
          reject('zero-voltage-glitch');
        } else {
          stats.badTail += 1;
          reject('bad-tail');
        }
        // Whole frame is isolated: never salvage its samples.
        buffer = buffer.slice(total);
        continue;
      }
      const decoded = decodePayload(frame, id, total);
      stats.frames += 1;
      if (decoded.kind === 'version') {
        stats.versionFrames += 1;
      } else if (decoded.kind === 'ack') {
        stats.ackFrames += 1;
      } else {
        stats.sampleFrames += 1;
        stats.samples += decoded.samples.length;
      }
      frames.push(decoded);
      buffer = buffer.slice(total);
    }
    // Hard bound on any residual partial buffer: a bogus sync must not accumulate.
    if (buffer.length > maxPendingBytes) {
      const excess = buffer.length - maxPendingBytes;
      noteDirty(excess);
      buffer = buffer.slice(excess);
    }
    return frames;
  }

  return {
    /** Feed raw bytes (any chunk split) and receive every frame completed now. */
    push(chunk) {
      const bytes = bytesOf(chunk);
      if (bytes.length === 0) return [];
      for (const value of bytes) buffer.push(value);
      return drain();
    },
    /** Release pending bytes at end of stream; incomplete frames are counted, never emitted. */
    flush() {
      if (buffer.length > 0) {
        stats.incomplete += 1;
        noteDirty(buffer.length);
        buffer = [];
      }
      dirtyRunOpen = false;
      return [];
    },
    get stats() {
      return { ...stats, rejects: { ...stats.rejects } };
    },
    get pendingBytes() {
      return buffer.length;
    },
  };
}

/** Encode a single frame with validated byte values and length bounds. */
export function encodeEmk850Frame(id, data = [], { maxFrameBytes = EMK850_MAX_FRAME_BYTES } = {}) {
  if (!Number.isInteger(id) || id < 0 || id > 0xFF) throw new TypeError('frame id must be a byte');
  if (!Array.isArray(data)) throw new TypeError('frame data must be an array of bytes');
  for (const byte of data) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 0xFF) throw new TypeError('frame data bytes must be 0..255');
  }
  const len = 1 + data.length + 1;
  if (len < EMK850_MIN_LEN || len + 3 > maxFrameBytes || len > EMK850_MAX_LEN) {
    const error = new Error(`frame length ${len} is out of bounds`);
    error.code = POWER_ERROR_CODES.PROTOCOL_ERROR;
    throw error;
  }
  return Uint8Array.from([0xED, 0xFD, len, id, ...data, 0x00]);
}

function uint16Le(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xFFFF) {
    const error = new Error(`${label} must be an integer 0..65535`);
    error.code = POWER_ERROR_CODES.INVALID_ARGUMENT;
    throw error;
  }
  return [value & 0xFF, (value >> 8) & 0xFF];
}

export const EMK850_ENCODERS = Object.freeze({
  version: () => encodeEmk850Frame(EMK850_COMMAND_IDS.VERSION_QUERY, []),
  pause: () => encodeEmk850Frame(EMK850_COMMAND_IDS.PAUSE, []),
  resume: () => encodeEmk850Frame(EMK850_COMMAND_IDS.RESUME, []),
  stop_output: () => encodeEmk850Frame(EMK850_COMMAND_IDS.STOP_OUTPUT, []),
  voltage_upload_enable: () => encodeEmk850Frame(EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_ENABLE, []),
  voltage_upload_disable: () => encodeEmk850Frame(EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_DISABLE, []),
  set_rate: (rate) => encodeEmk850Frame(EMK850_COMMAND_IDS.SET_RATE, uint16Le(rate, 'rate')),
  /**
   * 0x73 one-key start / set voltage. The measured frame omits the optional
   * precision byte when precision is 0 (`ED FD 04 73 60 00 00` for 9.6 V).
   */
  start: ({ raw, precision = 0 }) => {
    if (!Number.isInteger(precision) || (precision !== 0 && precision !== 1)) {
      const error = new Error('precision must be 0 or 1');
      error.code = POWER_ERROR_CODES.INVALID_ARGUMENT;
      throw error;
    }
    const voltageBytes = uint16Le(raw, 'voltageRaw');
    return encodeEmk850Frame(
      EMK850_COMMAND_IDS.ONE_KEY_START,
      precision === 0 ? voltageBytes : [...voltageBytes, precision],
    );
  },
  set_voltage: ({ raw, precision = 0 }) => EMK850_ENCODERS.start({ raw, precision }),
});

/** Encode a whitelisted command name; unknown/forbidden names are rejected structurally. */
export function encodeEmk850Command(name, params = {}) {
  if (typeof name !== 'string' || !Object.hasOwn(EMK850_ENCODERS, name)) {
    return powerError(POWER_ERROR_CODES.UNSUPPORTED, `command ${String(name)} is not in the verified whitelist`);
  }
  try {
    return { ok: true, bytes: EMK850_ENCODERS[name](params) };
  } catch (error) {
    return powerError(
      typeof error?.code === 'string' ? error.code : POWER_ERROR_CODES.INVALID_ARGUMENT,
      error instanceof Error ? error.message : String(error),
    );
  }
}
