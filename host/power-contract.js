/**
 * Cross-profile low-power analyzer contract (L0): tool/action vocabulary,
 * error codes, bounded limits, quantity/scale helpers and shared validation.
 *
 * This module is deliberately protocol-agnostic: it knows nothing about ED FD
 * framing, command ids, sample ratios or fixed point counts. Those live in the
 * profile adapter/codec (see power-emk850-adapter.js / power-emk850-codec.js).
 */

/** The four public MCP tool names of the optional power module. */
export const POWER_TOOL_NAMES = Object.freeze([
  'power_session',
  'power_control',
  'power_read',
  'power_events',
]);

/** Tool name -> host action name (one independent action per tool). */
export const POWER_TOOL_ACTIONS = Object.freeze({
  power_session: 'power.session',
  power_control: 'power.control',
  power_read: 'power.read',
  power_events: 'power.events',
});

export const POWER_ACTION_LIST = Object.freeze(Object.values(POWER_TOOL_ACTIONS));
export const POWER_SESSION_ACTION = POWER_TOOL_ACTIONS.power_session;
export const POWER_CONTROL_ACTION = POWER_TOOL_ACTIONS.power_control;
export const POWER_READ_ACTION = POWER_TOOL_ACTIONS.power_read;
export const POWER_EVENTS_ACTION = POWER_TOOL_ACTIONS.power_events;

/** Session / telemetry-control verbs reachable through power_session only. */
export const POWER_SESSION_ACTIONS = Object.freeze([
  'list',
  'open',
  'close',
  'status',
  'pause',
  'resume',
  'set_rate',
  'voltage_upload',
]);

/** Output-control verbs reachable through power_control only. */
export const POWER_CONTROL_ACTIONS = Object.freeze([
  'start',
  'set_voltage',
  'stop_output',
]);

/** Read views reachable through power_read only. */
export const POWER_READ_ACTIONS = Object.freeze(['buckets', 'raw']);

/** Unified error codes: one stable code per distinct failure class. */
export const POWER_ERROR_CODES = Object.freeze({
  DEVICE_UNKNOWN: 'power/device-unknown',
  DEVICE_AMBIGUOUS: 'power/device-ambiguous',
  LEASE_CONFLICT: 'power/lease-conflict',
  UNSUPPORTED: 'power/unsupported',
  INVALID_ARGUMENT: 'power/invalid-argument',
  STATE_UNKNOWN: 'power/state-unknown',
  TIMEOUT: 'power/timeout',
  PROTOCOL_ERROR: 'power/protocol-error',
  SESSION_UNKNOWN: 'power/session-unknown',
  NOT_OPEN: 'power/not-open',
  BUSY: 'power/busy',
  CURSOR_EXPIRED: 'power/cursor-expired',
  DISCONNECTED: 'power/disconnected',
  COMMAND_FAILED: 'power/command-failed',
  AUTHORIZATION_DENIED: 'power/authorization-denied',
  AUDIT_UNAVAILABLE: 'power/audit-unavailable',
});

/** Hard limits shared by all power profiles; widths never drive unbounded allocation. */
export const POWER_LIMITS = Object.freeze({
  // Bounded frame pending queue / decoder buffer.
  maxPendingFrames: 512,
  maxDecoderBytes: 4096,
  // Raw validated sample ring.
  maxRawSamples: 65536,
  defaultRawWindow: 2048,
  maxRawWindow: 4096,
  // Bucket queries.
  maxBucketWidthMs: 60_000,
  defaultBucketWidthMs: 1_000,
  maxBuckets: 2_000,
  // Frontend fact/event cursor ring.
  maxEvents: 4096,
  defaultEventsLimit: 256,
  maxEventsLimit: 512,
  // Session count cap per host.
  maxSessions: 32,
  // Default command/handshake timeout.
  commandTimeoutMs: 1_500,
  handshakeTimeoutMs: 2_000,
});

/** Filter/rejection reasons counted per bucket and globally. */
export const POWER_FILTER_REASONS = Object.freeze([
  'bad-tail',
  'bad-length',
  'bad-type',
  'dirty-packet',
  'negative-value',
  'out-of-range',
  'overflow',
  'nan',
]);

export const POWER_OUTPUT_STATES = Object.freeze(['unknown', 'off', 'on']);
export const POWER_LINK_STATES = Object.freeze(['ready', 'unknown', 'disconnected', 'closed']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Stable structured failure envelope used by every power module. */
export function powerError(code, message, details = undefined, extra = undefined) {
  const error = { code, message };
  if (details !== null && typeof details === 'object') error.details = details;
  return {
    ok: false,
    error,
    ...(extra !== null && typeof extra === 'object' ? extra : {}),
  };
}

export function powerOk(value, extra = undefined) {
  return { ok: true, value, ...(extra !== null && typeof extra === 'object' ? extra : {}) };
}

export function isPowerErrorCode(code) {
  return typeof code === 'string' && Object.values(POWER_ERROR_CODES).includes(code);
}

/**
 * Parse a decimal literal (string or finite number) into an exact rational.
 * No binary floating point rounding is introduced: 9.65 stays 965/100.
 *
 * @param {unknown} value
 * @returns {{ ok: true, numerator: bigint, denominator: bigint } | { ok: false, reason: string }}
 */
export function parseDecimalRational(value) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false, reason: 'not-finite' };
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    return { ok: false, reason: 'not-number' };
  }
  if (text === '') return { ok: false, reason: 'empty' };
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    return { ok: false, reason: 'malformed' };
  }
  let sign = 1n;
  if (text.startsWith('-')) { sign = -1n; text = text.slice(1); }
  else if (text.startsWith('+')) { text = text.slice(1); }
  let exponent = 0;
  const expIndex = text.search(/[eE]/);
  if (expIndex >= 0) {
    exponent = Number.parseInt(text.slice(expIndex + 1), 10);
    text = text.slice(0, expIndex);
    if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) {
      return { ok: false, reason: 'exponent-out-of-range' };
    }
  }
  const dot = text.indexOf('.');
  let digits = text;
  let fractionDigits = 0;
  if (dot >= 0) {
    fractionDigits = text.length - dot - 1;
    digits = text.slice(0, dot) + text.slice(dot + 1);
  }
  if (digits === '' || !/^\d+$/.test(digits)) return { ok: false, reason: 'malformed' };
  let numerator = BigInt(digits) * sign;
  let denominator = 10n ** BigInt(fractionDigits);
  // Apply decimal exponent without losing exactness.
  const shift = exponent - fractionDigits;
  if (shift >= 0) {
    numerator *= 10n ** BigInt(shift);
    denominator = 1n;
  } else {
    denominator = 10n ** BigInt(-shift);
  }
  return { ok: true, numerator, denominator };
}

/**
 * Scale an exact rational by `scale`; only an exact integer result is accepted.
 * Returns null when the value cannot be represented without rounding.
 */
export function rationalToScaledInteger(rational, scale) {
  if (rational?.ok !== true) return null;
  if (!Number.isSafeInteger(scale) || scale <= 0) return null;
  const scaled = rational.numerator * BigInt(scale);
  const denominator = rational.denominator;
  if (scaled % denominator !== 0n) return null;
  const integer = scaled / denominator;
  if (integer > BigInt(Number.MAX_SAFE_INTEGER) || integer < BigInt(Number.MIN_SAFE_INTEGER)) return null;
  return Number(integer);
}

/** Convert raw scaled integer to display number. Callers still carry raw+scale. */
export function scaledNumber(raw, scale) {
  if (!Number.isFinite(raw) || !Number.isFinite(scale) || scale <= 0) return null;
  const value = raw / scale;
  return Number.isFinite(value) ? value : null;
}

/**
 * Compute power in mW from the same aligned voltage/current raw sample.
 * Voltage in V, current in mA => V * mA = mW. Exact integer math prevents
 * intermediate overflow; negative values, NaN and overflow are rejected.
 */
export function computePowerMw({
  voltageRaw,
  voltageScale,
  currentRaw,
  currentScale,
}) {
  const values = [voltageRaw, voltageScale, currentRaw, currentScale];
  if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value) || Number.isNaN(value))) {
    return { ok: false, reason: 'nan' };
  }
  if (voltageScale <= 0 || currentScale <= 0) return { ok: false, reason: 'overflow' };
  if (voltageRaw < 0 || currentRaw < 0) return { ok: false, reason: 'negative-value' };
  if (!Number.isSafeInteger(voltageRaw) || !Number.isSafeInteger(currentRaw)) {
    return { ok: false, reason: 'overflow' };
  }
  const numerator = BigInt(voltageRaw) * BigInt(currentRaw);
  const denominator = BigInt(voltageScale) * BigInt(currentScale);
  const asNumber = Number(numerator) / Number(denominator);
  if (!Number.isFinite(asNumber) || asNumber < 0 || asNumber > 1e12) {
    return { ok: false, reason: 'overflow' };
  }
  return { ok: true, mw: asNumber, numerator, denominator };
}

/** Format a raw/scale quantity into a compact MCP-facing object. */
export function formatQuantity(raw, scale, unit, decimals = 3) {
  const value = scaledNumber(raw, scale);
  if (value === null) return null;
  const factor = 10 ** Math.min(Math.max(0, decimals), 9);
  return {
    value: Math.round(value * factor) / factor,
    unit,
    raw,
    scale,
  };
}

export function parseScale(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function optionalIntegerInRange(value, min, max) {
  return value === undefined || (Number.isInteger(value) && value >= min && value <= max);
}

export { isPlainObject };
