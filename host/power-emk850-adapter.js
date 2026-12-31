/**
 * PA-EMK850+ device profile + adapter binding.
 *
 * The profile declares identity matching rules (VID/PID plus an exact device
 * description field OR a configured stable instance identity), serial transport
 * parameters (DTR=1 is an explicit transport flag), capability/control levels,
 * safety ranges, channel units/scales and the firmware capability matrix.
 *
 * Framing and numeric protocol constants stay in power-emk850-codec.js; generic
 * session/stream modules receive only this profile through the adapter.
 */

import {
  DEFAULT_BAUD_RATE,
  DEFAULT_DATA_BITS,
  DEFAULT_PARITY,
  DEFAULT_STOP_BITS,
} from './serial-open-options.js';
import {
  POWER_CONTROL_ACTIONS,
  POWER_ERROR_CODES,
  POWER_FILTER_REASONS,
  POWER_LIMITS,
  POWER_READ_ACTIONS,
  POWER_SESSION_ACTIONS,
  parseDecimalRational,
  powerError,
  rationalToScaledInteger,
} from './power-contract.js';
import {
  EMK850_COMMAND_IDS,
  EMK850_FORBIDDEN_COMMAND_IDS,
  EMK850_MAX_SAMPLES_PER_FRAME,
  EMK850_RATIOS,
  createEmk850Decoder,
  encodeEmk850Command,
} from './power-emk850-codec.js';

export const EMK850_VENDOR_ID = '0483';
export const EMK850_PRODUCT_ID = '5740';
export const EMK850_PROFILE_ID = 'pa-emk850-plus';
export const EMK850_EXACT_DESCRIPTIONS = Object.freeze(['EMKCom+', 'EMKCom']);

export const EMK850_SAFETY = Object.freeze({
  voltageSet: Object.freeze({
    unit: 'V',
    scale: EMK850_RATIOS.SET_VOLTAGE_SCALE,
    precision: 0,
    supportedPrecisions: Object.freeze([0]),
    minRaw: 0,
    maxRaw: 200,
    minV: 0,
    maxV: 20,
    // 0x73 encodes 0.1 V / LSB; values not exactly representable are rejected.
  }),
  rateHz: Object.freeze({ min: 1, max: 10_000, default: 100 }),
  telemetry: Object.freeze({
    voltageRawMin: 0,
    voltageRawMax: 2000,
    currentRawMin: 0,
    currentRawMax: 1_000_000_000,
  }),
});

const SESSION_CAPABILITIES = Object.freeze([...POWER_SESSION_ACTIONS]);
const CONTROL_CAPABILITIES = Object.freeze([...POWER_CONTROL_ACTIONS]);
const READ_CAPABILITIES = Object.freeze([...POWER_READ_ACTIONS]);

const CONTROL_LEVELS = Object.freeze({
  version: 'read-only',
  status: 'read-only',
  list: 'read-only',
  open: 'lifecycle',
  close: 'lifecycle',
  read: 'read-only',
  events: 'read-only',
  pause: 'telemetry-control',
  resume: 'telemetry-control',
  set_rate: 'telemetry-control',
  voltage_upload: 'telemetry-control',
  start: 'output-control',
  set_voltage: 'output-control',
  stop_output: 'fail-safe-stop',
});

/** Frozen profile descriptor exposed to generic session/service code. */
export const EMK850_PROFILE = Object.freeze({
  id: EMK850_PROFILE_ID,
  displayName: 'PA-EMK850+',
  profileVersion: 1,
  transport: Object.freeze({
    baudRate: DEFAULT_BAUD_RATE,
    dataBits: DEFAULT_DATA_BITS,
    stopBits: DEFAULT_STOP_BITS,
    parity: DEFAULT_PARITY,
    flow: 'none',
    dtr: true,
    rts: false,
    binary: true,
  }),
  deviceMatch: Object.freeze({
    vendorId: EMK850_VENDOR_ID,
    productId: EMK850_PRODUCT_ID,
    exactDescriptions: EMK850_EXACT_DESCRIPTIONS,
    // Optional exact stable instance ids (serial numbers / PnP instance ids)
    // supplied per deployment via createEmk850Adapter({ stableInstanceIds }).
    stableInstanceIds: Object.freeze([]),
  }),
  framing: Object.freeze({
    sync: Object.freeze([0xED, 0xFD]),
    maxFrameBytes: 64,
    maxSamplesPerFrame: EMK850_MAX_SAMPLES_PER_FRAME,
    tailByte: 0x00,
  }),
  channels: Object.freeze([
    Object.freeze({
      id: 'current',
      role: 'primary',
      unit: 'mA',
      scale: EMK850_RATIOS.CURRENT_SCALE,
      decimals: 5,
    }),
    Object.freeze({
      id: 'voltage',
      role: 'secondary',
      unit: 'V',
      scale: EMK850_RATIOS.VOLTAGE_SCALE,
      decimals: 3,
    }),
  ]),
  power: Object.freeze({
    unit: 'mW',
    from: Object.freeze(['voltage', 'current']),
    decimals: 3,
  }),
  capabilities: Object.freeze({
    session: SESSION_CAPABILITIES,
    control: CONTROL_CAPABILITIES,
    read: READ_CAPABILITIES,
    events: Object.freeze(['read']),
    commands: Object.freeze([
      'version',
      'pause',
      'resume',
      'set_rate',
      'voltage_upload_enable',
      'voltage_upload_disable',
      'start',
      'set_voltage',
      'stop_output',
    ]),
  }),
  controlLevels: CONTROL_LEVELS,
  safety: EMK850_SAFETY,
  limits: Object.freeze({
    maxSamplesPerFrame: EMK850_MAX_SAMPLES_PER_FRAME,
    maxFrameBytes: 64,
    maxPendingFrames: POWER_LIMITS.maxPendingFrames,
    maxRawSamples: POWER_LIMITS.maxRawSamples,
    maxBucketWidthMs: POWER_LIMITS.maxBucketWidthMs,
    maxEvents: POWER_LIMITS.maxEvents,
  }),
  // Profile-specific rejection reason owned by this codec (generic contract
  // carries only cross-profile reasons).
  filterReasons: Object.freeze(['zero-voltage-glitch']),
  forbiddenCommandIds: EMK850_FORBIDDEN_COMMAND_IDS,
});

/** Normalize a raw enumeration row (serialport / fake catalog) into a power descriptor. */
export function normalizePowerDevice(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pathValue = raw.path ?? raw.portPath ?? raw.comPath ?? raw.port;
  const path = typeof pathValue === 'string' && pathValue.trim() !== '' ? pathValue.trim() : null;
  if (path === null) return null;
  const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
  const normalizeUsbId = (value) => {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value >= 0 ? value.toString(16).toUpperCase().padStart(4, '0') : null;
    }
    const source = text(value);
    if (source === null) return null;
    const stripped = source.replace(/^0x/i, '');
    return /^[0-9a-fA-F]+$/.test(stripped) ? stripped.toUpperCase().padStart(4, '0') : null;
  };
  const descriptions = new Set();
  for (const key of [
    'busReportedDeviceDesc', 'BusReportedDeviceDesc', 'description', 'Description',
    'friendlyName', 'name', 'product', 'productName', 'manufacturer', 'pnpDescription',
  ]) {
    const value = text(raw[key]);
    if (value !== null) descriptions.add(value);
  }
  const pnpId = text(raw.pnpId ?? raw.PnpId ?? raw.instanceId);
  const serialNumber = text(raw.serialNumber);
  const stableId = text(raw.stableId) ?? pnpId ?? serialNumber ?? path.toUpperCase();
  const canonicalPath = path.replace(/^\\\\[?.]\\/, '').toUpperCase();
  return {
    path,
    canonicalPath,
    vendorId: normalizeUsbId(raw.vendorId ?? raw.vendor),
    productId: normalizeUsbId(raw.productId ?? raw.product),
    pnpId,
    serialNumber,
    stableId,
    deviceRef: text(raw.deviceRef) ?? stableId ?? canonicalPath,
    descriptions: [...descriptions],
    manufacturer: text(raw.manufacturer),
    raw,
  };
}

function identityMatches(identities, allowed) {
  if (allowed.length === 0) return false;
  for (const value of identities) {
    if (typeof value !== 'string' || value === '') continue;
    for (const candidate of allowed) {
      if (value === candidate) return true;
      if (value.toUpperCase() === String(candidate).trim().toUpperCase()) return true;
    }
  }
  return false;
}

/** Whether a normalized descriptor matches the EMK850+ profile. */
export function descriptorMatchesProfile(descriptor, profile = EMK850_PROFILE) {
  if (descriptor === null || typeof descriptor !== 'object') return false;
  const match = profile.deviceMatch;
  if (descriptor.vendorId !== match.vendorId.toUpperCase()) return false;
  if (descriptor.productId !== match.productId.toUpperCase()) return false;
  // VID/PID alone is a generic STM32 VCP and must never be sufficient.
  const descriptionMatch = (descriptor.descriptions ?? []).some((value) => match.exactDescriptions.includes(value));
  if (descriptionMatch) return true;
  return identityMatches(
    [descriptor.pnpId, descriptor.serialNumber, descriptor.stableId],
    match.stableInstanceIds ?? [],
  );
}

function describeDevice(device) {
  return {
    deviceRef: device.deviceRef,
    path: device.path,
    vendorId: device.vendorId,
    productId: device.productId,
    stableId: device.stableId,
    pnpId: device.pnpId,
    serialNumber: device.serialNumber,
    descriptions: [...device.descriptions],
  };
}

/**
 * Resolve exactly one matching candidate. Multiple same-VID/PID or same
 * description candidates without a unique selector return ambiguous; never
 * chooses the first candidate.
 */
export function resolveEmk850Device(rawDevices, selector = {}, profile = EMK850_PROFILE) {
  const devices = (Array.isArray(rawDevices) ? rawDevices : [])
    .map((raw) => (raw?.canonicalPath !== undefined && Array.isArray(raw?.descriptions) ? raw : normalizePowerDevice(raw)))
    .filter((device) => device !== null);
  for (const key of ['path', 'stableId', 'deviceRef']) {
    if (selector?.[key] !== undefined) {
      if (typeof selector[key] !== 'string' || selector[key].trim() === '') {
        return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `${key} must be a non-empty string when supplied`, {
          reason: 'invalid-selector',
          selector: key,
        });
      }
    }
  }
  const requestedPath = typeof selector.path === 'string'
    ? selector.path.trim().replace(/^\\\\[?.]\\/, '').toUpperCase()
    : null;
  const requestedStable = typeof selector.stableId === 'string'
    ? selector.stableId.trim()
    : null;
  const requestedRef = typeof selector.deviceRef === 'string'
    ? selector.deviceRef.trim()
    : null;

  let candidates = devices;
  if (requestedPath !== null) {
    candidates = candidates.filter((device) => device.canonicalPath === requestedPath);
  }
  if (requestedStable !== null) {
    candidates = candidates.filter((device) => (
      device.stableId === requestedStable
      || device.pnpId === requestedStable
      || device.serialNumber === requestedStable
      || (typeof device.pnpId === 'string' && device.pnpId.toUpperCase() === requestedStable.toUpperCase())
    ));
  }
  if (requestedRef !== null) {
    candidates = candidates.filter((device) => (
      device.deviceRef === requestedRef
      || device.deviceRef.toUpperCase() === requestedRef.toUpperCase()
    ));
  }
  if (candidates.length === 0) {
    return powerError(POWER_ERROR_CODES.DEVICE_UNKNOWN, 'no matching PA-EMK850+ device was found', {
      reason: 'device-unknown',
    });
  }
  // Profile match is part of candidate adjudication: a generic VCP with the
  // same VID/PID is not a profile candidate. Never silently choose among
  // multiple profile matches.
  const matched = candidates.filter((device) => descriptorMatchesProfile(device, profile));
  if (matched.length === 0) {
    return powerError(
      POWER_ERROR_CODES.DEVICE_UNKNOWN,
      'device is a generic USB serial candidate, not an exact accepted PA-EMK850+ profile match',
      { reason: 'profile-mismatch' },
    );
  }
  if (matched.length > 1) {
    return powerError(POWER_ERROR_CODES.DEVICE_AMBIGUOUS, 'multiple candidate devices match; refusing to pick the first', {
      reason: 'device-ambiguous',
      candidateCount: matched.length,
      candidates: matched.slice(0, 16).map((device) => ({
        path: device.path,
        deviceRef: device.deviceRef,
        stableId: device.stableId,
      })),
    });
  }
  const device = matched[0];
  return { ok: true, device: { ...device, public: describeDevice(device) } };
}

/**
 * Firmware parsing: measured format `PA-EMK850+-KL-24090301-00000000`
 * (fixture serial sanitized). Unknown/malformed strings stay unknown and
 * downgrade to minimal read-only; arbitrary suffixes are not accepted.
 */
export function parseEmk850Firmware(version) {
  if (typeof version !== 'string') {
    return { known: false, raw: version ?? null, model: null, firmwareCode: null, build: null, malformed: true };
  }
  const text = version.trim();
  const match = /^PA-EMK850\+-(.*)$/.exec(text);
  if (match === null) {
    return { known: false, raw: text, model: null, firmwareCode: null, build: null, malformed: true };
  }
  const rest = match[1];
  const codeMatch = rest.length <= 80
    ? /^KL-(\d{6})(\d{0,2})-(\d{1,16})$/.exec(rest)
    : null;
  if (codeMatch === null) {
    return { known: false, raw: text, model: 'PA-EMK850+', firmwareCode: null, build: null, malformed: true };
  }
  const build = `${codeMatch[1]}${codeMatch[2]}`;
  return {
    known: true,
    raw: text,
    model: 'PA-EMK850+',
    firmwareCode: codeMatch[1],
    build,
    serial: codeMatch[3],
    malformed: false,
  };
}

/** Capability matrix: unknown/malformed firmware -> minimal read-only. */
export function emk850CapabilitiesFor(version, profile = EMK850_PROFILE) {
  const parsed = parseEmk850Firmware(version);
  if (!parsed.known) {
    return Object.freeze({
      profileId: profile.id,
      firmware: parsed,
      known: false,
      minimalReadOnly: true,
      session: Object.freeze(['list', 'open', 'close', 'status']),
      control: Object.freeze([]),
      read: READ_CAPABILITIES,
      events: Object.freeze(['read']),
      telemetry: Object.freeze([]),
      commands: Object.freeze(['version']),
      supportsExtendedStart: false,
      supportsFaultInfo: false,
      maxSamplesPerFrame: profile.framing.maxSamplesPerFrame,
    });
  }
  const is240903 = String(parsed.firmwareCode).startsWith('240903');
  return Object.freeze({
    profileId: profile.id,
    firmware: parsed,
    known: true,
    minimalReadOnly: false,
    session: SESSION_CAPABILITIES,
    control: CONTROL_CAPABILITIES,
    read: READ_CAPABILITIES,
    events: Object.freeze(['read']),
    telemetry: Object.freeze(['pause', 'resume', 'set_rate', 'voltage_upload']),
    commands: Object.freeze([
      ...profile.capabilities.commands,
    ]),
    // Firmware 240903 ignores/never answers 0xFB and 0xFC; never send them.
    supportsExtendedStart: false,
    supportsFaultInfo: false,
    blockedFirmwareCommands: is240903 ? Object.freeze(['extended_start_0xFB', 'fault_info_0xFC']) : Object.freeze([]),
    maxSamplesPerFrame: profile.framing.maxSamplesPerFrame,
  });
}

/** Convert a requested voltage (V) into the exact 0.1 V integer target. */
export function encodeEmk850VoltageTarget(value, profile = EMK850_PROFILE) {
  const rational = parseDecimalRational(value);
  if (rational.ok !== true) {
    return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `voltage target is not a valid decimal: ${rational.reason}`, {
      reason: 'malformed-voltage',
    });
  }
  const safety = profile.safety.voltageSet;
  const raw = rationalToScaledInteger(rational, safety.scale);
  if (raw === null) {
    return powerError(
      POWER_ERROR_CODES.INVALID_ARGUMENT,
      `voltage target ${String(value)} cannot be represented exactly with scale 1/${safety.scale} V`,
      { reason: 'unrepresentable-voltage', scale: safety.scale },
    );
  }
  if (raw < safety.minRaw || raw > safety.maxRaw) {
    return powerError(
      POWER_ERROR_CODES.INVALID_ARGUMENT,
      `voltage target ${String(value)} V is outside the declared safety range ${safety.minV}..${safety.maxV} V`,
      { reason: 'voltage-out-of-range', minV: safety.minV, maxV: safety.maxV },
    );
  }
  return { ok: true, raw, precision: safety.precision, scale: safety.scale, volts: raw / safety.scale };
}

/** Profile-bound adapter used by generic session/service code. */
export function createEmk850Adapter(options = {}) {
  const baseProfile = options.profile ?? EMK850_PROFILE;
  const stableInstanceIds = Array.isArray(options.stableInstanceIds)
    ? [...new Set(options.stableInstanceIds.filter((value) => typeof value === 'string' && value.trim() !== ''))]
    : [...baseProfile.deviceMatch.stableInstanceIds];
  const profile = stableInstanceIds.length === 0
    ? baseProfile
    : Object.freeze({
      ...baseProfile,
      deviceMatch: Object.freeze({ ...baseProfile.deviceMatch, stableInstanceIds: Object.freeze(stableInstanceIds) }),
    });
  const decoderMaxSamples = options.maxSamplesPerFrame ?? profile.framing.maxSamplesPerFrame;

  function commandProblem(command, capabilities) {
    if (typeof command !== 'string' || !profile.capabilities.commands.includes(command)) {
      return powerError(POWER_ERROR_CODES.UNSUPPORTED, `command ${String(command)} is not supported by this profile`);
    }
    // The read-only version query is the handshake itself and is always allowed
    // before capabilities are known.
    if (command === 'version') return null;
    if (capabilities === null || typeof capabilities !== 'object') {
      return powerError(POWER_ERROR_CODES.STATE_UNKNOWN, 'device capabilities are not known yet');
    }
    if (Array.isArray(capabilities.commands) && !capabilities.commands.includes(command)) {
      return powerError(
        POWER_ERROR_CODES.UNSUPPORTED,
        capabilities.minimalReadOnly === true
          ? 'firmware is unknown or malformed; only minimal read-only capabilities are enabled'
          : `command ${command} is not enabled for firmware ${capabilities.firmware?.raw ?? 'unknown'}`,
        { reason: 'capability-denied', command },
      );
    }
    if (capabilities.minimalReadOnly === true && command !== 'version') {
      return powerError(
        POWER_ERROR_CODES.UNSUPPORTED,
        'firmware is unknown or malformed; only minimal read-only capabilities are enabled',
        { reason: 'minimal-read-only', command },
      );
    }
    return null;
  }

  function buildCommand(command, params = {}, capabilities = null) {
    const denied = commandProblem(command, capabilities);
    if (denied !== null) return denied;
    if (command === 'start' || command === 'set_voltage') {
      let raw = params?.raw;
      let precision = params?.precision ?? 0;
      if (raw === undefined) {
        if (params?.voltage === undefined) {
          return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `${command} requires voltage`, {
            reason: 'missing-voltage',
          });
        }
        const encoded = encodeEmk850VoltageTarget(params.voltage, profile);
        if (encoded.ok !== true) return encoded;
        raw = encoded.raw;
        precision = encoded.precision;
      }
      if (!Number.isSafeInteger(raw) || raw < profile.safety.voltageSet.minRaw || raw > profile.safety.voltageSet.maxRaw) {
        return powerError(
          POWER_ERROR_CODES.INVALID_ARGUMENT,
          `voltage raw target must be an integer ${profile.safety.voltageSet.minRaw}..${profile.safety.voltageSet.maxRaw}`,
          { reason: 'voltage-out-of-range', minRaw: profile.safety.voltageSet.minRaw, maxRaw: profile.safety.voltageSet.maxRaw },
        );
      }
      if (precision !== profile.safety.voltageSet.precision) {
        return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'only precision 0 is enabled for the verified 0x73 command', {
          reason: 'precision-unsupported',
        });
      }
      return encodeEmk850Command(command, { raw, precision });
    }
    if (command === 'set_rate') {
      const rate = params?.rate ?? params?.rateHz;
      const range = profile.safety.rateHz;
      if (!Number.isInteger(rate) || rate < range.min || rate > range.max) {
        return powerError(
          POWER_ERROR_CODES.INVALID_ARGUMENT,
          `rateHz must be an integer ${range.min}..${range.max}`,
          { reason: 'rate-out-of-range' },
        );
      }
      return encodeEmk850Command('set_rate', rate);
    }
    if (command === 'voltage_upload_enable' || command === 'voltage_upload_disable') {
      return encodeEmk850Command(command, {});
    }
    return encodeEmk850Command(command, params);
  }

  function responseIdFor(command) {
    switch (command) {
      case 'version': return EMK850_COMMAND_IDS.VERSION_RESPONSE;
      case 'start':
      case 'set_voltage': return EMK850_COMMAND_IDS.ONE_KEY_START;
      case 'stop_output': return EMK850_COMMAND_IDS.STOP_OUTPUT;
      case 'pause': return EMK850_COMMAND_IDS.PAUSE;
      case 'resume': return EMK850_COMMAND_IDS.RESUME;
      case 'set_rate': return EMK850_COMMAND_IDS.SET_RATE;
      case 'voltage_upload_enable': return EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_ENABLE;
      case 'voltage_upload_disable': return EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_DISABLE;
      default: return null;
    }
  }

  function classifySample({ channel, raw }) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || Number.isNaN(raw)) {
      return POWER_FILTER_REASONS.includes('nan') ? 'nan' : null;
    }
    if (!Number.isSafeInteger(raw)) return POWER_FILTER_REASONS.includes('overflow') ? 'overflow' : null;
    if (raw < 0) return POWER_FILTER_REASONS.includes('negative-value') ? 'negative-value' : null;
    const telemetry = profile.safety.telemetry;
    if (channel === 'voltage' && (raw < telemetry.voltageRawMin || raw > telemetry.voltageRawMax)) {
      return POWER_FILTER_REASONS.includes('out-of-range') ? 'out-of-range' : null;
    }
    if (channel === 'current' && (raw < telemetry.currentRawMin || raw > telemetry.currentRawMax)) {
      return POWER_FILTER_REASONS.includes('out-of-range') ? 'out-of-range' : null;
    }
    return null;
  }

  return Object.freeze({
    profile,
    ratios: EMK850_RATIOS,
    createDecoder: () => createEmk850Decoder({
      maxSamplesPerFrame: decoderMaxSamples,
      maxFrameBytes: profile.framing.maxFrameBytes,
    }),
    normalizeDevice: normalizePowerDevice,
    matchesDevice: (device) => descriptorMatchesProfile(device, profile),
    resolveDevice: (devices, selector) => resolveEmk850Device(devices, selector, profile),
    parseFirmware: parseEmk850Firmware,
    capabilitiesFor: (version) => emk850CapabilitiesFor(version, profile),
    encodeVoltageTarget: (value) => encodeEmk850VoltageTarget(value, profile),
    buildCommand,
    responseIdFor,
    classifySample,
    forbiddenCommandIds: EMK850_FORBIDDEN_COMMAND_IDS,
    commandIds: EMK850_COMMAND_IDS,
  });
}

export { EMK850_COMMAND_IDS, EMK850_MAX_SAMPLES_PER_FRAME };
