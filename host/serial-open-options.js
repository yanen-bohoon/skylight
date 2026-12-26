/**
 * The one vocabulary for opening a serial port.
 *
 * The panel RPC, the agent session tool, the CLI bridge and the transports used
 * to carry four drifting copies of "what may be passed when opening a port".
 * `parseSerialOpenOptions` is now the only place that validates and normalizes a
 * request; `createSerialOpenOptions` turns the accepted values into serialport
 * options. This module is L0: no fs/net/child_process, no npm packages — shape
 * and value adjudication only.
 */

export const DEFAULT_BAUD_RATE = 115200;
export const DEFAULT_DATA_BITS = 8;
export const DEFAULT_PARITY = 'none';
export const DEFAULT_STOP_BITS = 1;
export const DEFAULT_FLOW = 'none';
export const DEFAULT_RECONNECT_DELAYS_MS = Object.freeze([250, 500, 1000, 2000, 5000, 10000]);
export const SERIAL_KINDS = Object.freeze(['native', 'bridge', 'unknown']);
export const DATA_BITS_VALUES = Object.freeze([5, 6, 7, 8]);
export const PARITY_VALUES = Object.freeze(['none', 'even', 'odd']);
export const STOP_BITS_VALUES = Object.freeze([1, 2]);
export const FLOW_VALUES = Object.freeze(['none', 'rtscts']);

function invalid(message) {
  return { ok: false, message };
}

/**
 * Validate one open request and return options the service can take directly.
 *
 * Optional fields are emitted only when supplied, so changing the entry point
 * cannot change the observable shape of the session. baudRate is the one
 * defaulted field: 115200 lives here, nowhere else.
 *
 * There is exactly one persistent session kind: an offline device is a
 * recoverable state, not an error. Recovery is always enabled. Legacy
 * `presencePolicy` and `autoReconnect` switches are explicitly rejected so an
 * old caller cannot believe it still controls recovery; optional `stableId`
 * binds discovery to a device identity so a returning device can be reclaimed
 * across COM renumbering.
 *
 * @param {unknown} request
 * @returns {{ ok: true, options: object } | { ok: false, message: string }}
 */
export function parseSerialOpenOptions(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return invalid('session/open payload must be an object');
  }
  for (const legacy of ['presencePolicy', 'autoReconnect']) {
    if (request[legacy] !== undefined) {
      return invalid(`session/open ${legacy} is no longer supported: persistent sessions always recover`);
    }
  }

  const {
    path,
    baudRate,
    kind,
    stableId,
    absenceTimeoutMs,
    waitForDeviceMs,
    reconnectDelaysMs,
    maxLines,
    maxBytes,
    dataBits,
    parity,
    stopBits,
    flow,
    rts,
    dtr,
    workspaceDevSessionId,
    targetDeviceId,
  } = request;

  const normalizedPath = typeof path === 'string' ? path.trim() : '';
  if (normalizedPath.length === 0 && !(typeof stableId === 'string' && stableId.trim().length > 0)) {
    return invalid('session/open requires a non-empty path or stableId');
  }

  const normalizedBaudRate = baudRate === undefined ? DEFAULT_BAUD_RATE : baudRate;
  if (!Number.isInteger(normalizedBaudRate) || normalizedBaudRate <= 0) {
    return invalid('session/open baudRate must be a positive integer');
  }

  if (kind !== undefined && !SERIAL_KINDS.includes(kind)) {
    return invalid('session/open kind must be native, bridge, or unknown');
  }

  let normalizedStableId;
  if (stableId !== undefined) {
    if (typeof stableId !== 'string' || stableId.trim().length === 0) {
      return invalid('session/open stableId must be a non-empty string');
    }
    normalizedStableId = stableId.trim();
  }
  if (normalizedStableId === undefined && normalizedPath.length === 0) {
    return invalid('session/open requires a non-empty path or stableId');
  }

  for (const [name, value] of [['absenceTimeoutMs', absenceTimeoutMs], ['waitForDeviceMs', waitForDeviceMs]]) {
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
      return invalid(`session/open ${name} must be a non-negative integer`);
    }
  }

  if (reconnectDelaysMs !== undefined) {
    if (!Array.isArray(reconnectDelaysMs) || reconnectDelaysMs.length === 0) {
      return invalid('session/open reconnectDelaysMs must be a non-empty array');
    }
    if (reconnectDelaysMs.some((delay) => !Number.isInteger(delay) || delay < 0)) {
      return invalid('session/open reconnectDelaysMs must contain non-negative integers');
    }
  }

  for (const [name, value] of [['maxLines', maxLines], ['maxBytes', maxBytes]]) {
    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
      return invalid(`session/open ${name} must be a positive integer`);
    }
  }

  if (dataBits !== undefined && !DATA_BITS_VALUES.includes(dataBits)) {
    return invalid('session/open dataBits must be 5, 6, 7, or 8');
  }
  if (parity !== undefined && !PARITY_VALUES.includes(parity)) {
    return invalid('session/open parity must be none, even, or odd');
  }
  if (stopBits !== undefined && !STOP_BITS_VALUES.includes(stopBits)) {
    return invalid('session/open stopBits must be 1 or 2');
  }
  if (flow !== undefined && !FLOW_VALUES.includes(flow)) {
    return invalid('session/open flow must be none or rtscts');
  }
  if (rts !== undefined && typeof rts !== 'boolean') {
    return invalid('session/open rts must be a boolean');
  }
  if (dtr !== undefined && typeof dtr !== 'boolean') {
    return invalid('session/open dtr must be a boolean');
  }

  for (const [label, value] of [['workspaceDevSessionId', workspaceDevSessionId], ['targetDeviceId', targetDeviceId]]) {
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '' || value.trim().length > 200)) {
      return invalid(`session/open ${label} must be a non-empty identifier`);
    }
  }
  return {
    ok: true,
    options: {
      baudRate: normalizedBaudRate,
      ...normalizedPath.length === 0 ? {} : { path: normalizedPath },
      ...kind === undefined ? {} : { kind },
      ...normalizedStableId === undefined ? {} : { stableId: normalizedStableId },
      ...absenceTimeoutMs === undefined ? {} : { absenceTimeoutMs },
      ...waitForDeviceMs === undefined ? {} : { waitForDeviceMs },
      ...reconnectDelaysMs === undefined ? {} : { reconnectDelaysMs: [...reconnectDelaysMs] },
      ...maxLines === undefined ? {} : { maxLines },
      ...maxBytes === undefined ? {} : { maxBytes },
      ...dataBits === undefined ? {} : { dataBits },
      ...parity === undefined ? {} : { parity },
      ...stopBits === undefined ? {} : { stopBits },
      ...flow === undefined ? {} : { flow },
      ...rts === undefined ? {} : { rts },
      ...dtr === undefined ? {} : { dtr },
    },
  };
}

/**
 * Validate an online reconfiguration request for an existing serial session.
 *
 * Reuses the same framing vocabulary as `parseSerialOpenOptions` (dataBits
 * 5/6/7/8, parity none/even/odd, stopBits 1/2, flow none/rtscts, baudRate a
 * positive integer). Only supplied fields are returned; at least one of the
 * five must be present.
 *
 * @param {unknown} request
 * @returns {{ ok: true, options: object } | { ok: false, message: string }}
 */
export function parseSerialConfigureOptions(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return invalid('serial.configure payload must be an object');
  }
  const { baudRate, dataBits, parity, stopBits, flow } = request;
  if (baudRate === undefined && dataBits === undefined && parity === undefined
    && stopBits === undefined && flow === undefined) {
    return invalid('serial.configure requires at least one of baudRate, dataBits, parity, stopBits, flow');
  }
  if (baudRate !== undefined && (!Number.isInteger(baudRate) || baudRate <= 0)) {
    return invalid('serial.configure baudRate must be a positive integer');
  }
  if (dataBits !== undefined && !DATA_BITS_VALUES.includes(dataBits)) {
    return invalid('serial.configure dataBits must be 5, 6, 7, or 8');
  }
  if (parity !== undefined && !PARITY_VALUES.includes(parity)) {
    return invalid('serial.configure parity must be none, even, or odd');
  }
  if (stopBits !== undefined && !STOP_BITS_VALUES.includes(stopBits)) {
    return invalid('serial.configure stopBits must be 1 or 2');
  }
  if (flow !== undefined && !FLOW_VALUES.includes(flow)) {
    return invalid('serial.configure flow must be none or rtscts');
  }
  return {
    ok: true,
    options: {
      ...baudRate === undefined ? {} : { baudRate },
      ...dataBits === undefined ? {} : { dataBits },
      ...parity === undefined ? {} : { parity },
      ...stopBits === undefined ? {} : { stopBits },
      ...flow === undefined ? {} : { flow },
    },
  };
}

/**
 * Build serialport open options from the framing values shared by the Host
 * session and the direct transport. Omitted values are left out so serialport
 * can apply its own defaults.
 *
 * @param {{
 *   path: string,
 *   baudRate?: number,
 *   dataBits?: number | null,
 *   parity?: string | null,
 *   stopBits?: number | null,
 *   rtscts?: boolean | null,
 * }} options
 * @returns {object}
 */
export function createSerialOpenOptions({
  path,
  baudRate = DEFAULT_BAUD_RATE,
  dataBits,
  parity,
  stopBits,
  rtscts,
} = {}) {
  const options = { path, baudRate, autoOpen: false };
  if (Number.isInteger(dataBits)) options.dataBits = dataBits;
  if (typeof parity === 'string') options.parity = parity;
  if (Number.isInteger(stopBits)) options.stopBits = stopBits;
  if (typeof rtscts === 'boolean') options.rtscts = rtscts;
  return options;
}
