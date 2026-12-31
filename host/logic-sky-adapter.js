/**
 * SkylightProbe_U5 adapter: device identity matching, firmware config/read
 * constraints, side-effect disclosure and SKY1 command framing.
 *
 * Pure adapter (no I/O). All protocol wire details live in logic-codec.js.
 */

import {
  LA_BUF_LEN,
  LA_STATE,
  LA_WIDTH_16,
  LA_WIDTH_8,
  LOGIC_ERROR_CODES,
  LOGIC_SERIAL_PATTERN,
  SKYLIGHT_DEVICE,
  SKY_OPCODES,
  SKY_STATUS,
  firmwareStatusError,
  logicError,
} from './logic-contract.js';
import {
  buildSky1Request,
  classifyReadBurstResult,
  decodeControlStatus,
  decodeHelloCaps,
  decodeLaReadBurst,
  decodeLaStatus,
  decodeSky1Response,
  encodeLaConfig,
  encodeLaReadBurst,
  encodeLaStatus,
  validateLaConfig,
  validateReadBurstHost,
} from './logic-codec.js';
import { parseWinUsbInterfacePath } from './winusb-device-path.js';

export const SKYLIGHT_PROFILE = Object.freeze({
  id: 'SkylightProbe_U5',
  displayName: 'Skylight Probe U5 M1.1',
  transport: Object.freeze({
    kind: 'winusb',
    interfaceGuid: SKYLIGHT_DEVICE.interfaceGuid,
    interfaceNumber: SKYLIGHT_DEVICE.interfaceNumber,
    interfaceClass: SKYLIGHT_DEVICE.interfaceClass,
    outEndpoint: SKYLIGHT_DEVICE.outEndpoint,
    inEndpoint: SKYLIGHT_DEVICE.inEndpoint,
    maxPacketSize: SKYLIGHT_DEVICE.maxPacketSize,
    bulk: true,
  }),
  vendorId: SKYLIGHT_DEVICE.vendorId,
  productId: SKYLIGHT_DEVICE.productId,
  serialLength: 24,
  profiles: Object.freeze(['SkylightProbe_U5']),
});

function normalizeHexId(value, width = 4) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value.toString(16).toUpperCase().padStart(width, '0').slice(-width);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/^0x/i, '').toUpperCase();
  if (!new RegExp(`^[0-9A-F]{1,${width}}$`).test(text)) return null;
  return text.padStart(width, '0');
}

export function normalizeSerialNumber(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toUpperCase();
  return LOGIC_SERIAL_PATTERN.test(text) ? text : null;
}

function normalizeEndpoints(raw) {
  const list = [];
  const push = (addressValue, typeValue, mpsValue) => {
    const address = normalizeHexId(addressValue, 2);
    if (address === null) return;
    const type = typeof typeValue === 'string'
      ? typeValue.trim().toLowerCase()
      : (typeValue === 2 || typeValue === undefined ? 'bulk' : String(typeValue));
    const mps = Number(mpsValue);
    list.push({ address: Number.parseInt(address, 16), type, maxPacketSize: mps });
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry === null || typeof entry !== 'object') {
        if (typeof entry === 'number' || typeof entry === 'string') push(entry, 'bulk', raw.mps ?? undefined);
        continue;
      }
      push(
        entry.address ?? entry.endpoint ?? entry.pipeId ?? entry.pipe_id,
        entry.type ?? entry.pipeType ?? entry.pipe_type ?? 'bulk',
        entry.maxPacketSize ?? entry.max_packet_size ?? entry.mps ?? entry.maximumPacketSize ?? entry.MaximumPacketSize,
      );
    }
  } else if (raw !== null && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      const mps = value !== null && typeof value === 'object'
        ? (value.maxPacketSize ?? value.mps ?? value.maximumPacketSize)
        : value;
      const type = value !== null && typeof value === 'object'
        ? (value.type ?? value.pipeType ?? 'bulk')
        : 'bulk';
      push(key, type, mps);
    }
  }
  list.sort((a, b) => a.address - b.address);
  return list;
}

/**
 * Strictly normalize and validate one probe observation. Missing/invalid
 * serial, wrong VID/PID/interface/class/GUID, non-bulk endpoints or any
 * endpoint set other than exactly {0x06, 0x86} with MPS 512 is rejected.
 */
export function normalizeLogicDevice(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'device-not-object', message: 'device observation must be an object' };
  }
  const vendorId = normalizeHexId(raw.vendorId ?? raw.vid);
  const productId = normalizeHexId(raw.productId ?? raw.pid);
  if (vendorId !== SKYLIGHT_DEVICE.vendorId || productId !== SKYLIGHT_DEVICE.productId) {
    return { ok: false, reason: 'vid-pid-mismatch', message: `device ${String(vendorId)}:${String(productId)} is not 1209:0001` };
  }
  const interfaceNumberRaw = raw.interfaceNumber ?? raw.interface_number ?? raw.mi;
  const interfaceNumber = normalizeHexId(interfaceNumberRaw, 2);
  if (interfaceNumber !== '05') {
    return { ok: false, reason: 'interface-number-mismatch', message: `interface ${String(interfaceNumberRaw)} is not 5` };
  }
  const interfaceClassRaw = raw.interfaceClass ?? raw.interface_class ?? raw.bInterfaceClass;
  const interfaceClass = normalizeHexId(interfaceClassRaw, 2);
  if (interfaceClass !== 'FF') {
    return { ok: false, reason: 'interface-class-mismatch', message: `interface class ${String(interfaceClassRaw)} is not 0xFF` };
  }
  if ((raw.interfaceSubClass ?? 0) !== 0 || (raw.interfaceProtocol ?? 0) !== 0) {
    return { ok: false, reason: 'interface-subclass-mismatch', message: 'interface subclass/protocol must be 0' };
  }
  const endpoints = normalizeEndpoints(raw.endpoints ?? raw.pipes ?? null);
  if (endpoints.length !== 2
    || endpoints[0].address !== SKYLIGHT_DEVICE.outEndpoint
    || endpoints[1].address !== SKYLIGHT_DEVICE.inEndpoint
    || endpoints.some((entry) => entry.type !== 'bulk' || entry.maxPacketSize !== SKYLIGHT_DEVICE.maxPacketSize)) {
    return {
      ok: false,
      reason: 'endpoint-mismatch',
      message: 'endpoints must be exactly 0x06/0x86 both Bulk MPS 512',
      endpoints,
    };
  }
  const serialNumber = normalizeSerialNumber(raw.serialNumber ?? raw.serial);
  if (serialNumber === null) {
    return { ok: false, reason: 'serial-invalid', message: 'probe serial number must be 24 uppercase HEX characters' };
  }
  const pathRaw = raw.interfacePath ?? raw.if5Path ?? raw.path ?? null;
  if (pathRaw !== null) {
    const parsed = parseWinUsbInterfacePath(pathRaw, {
      interfaceGuids: [SKYLIGHT_DEVICE.interfaceGuid],
      interfaceNumbers: ['05'],
    });
    if (parsed.ok !== true) {
      return { ok: false, reason: parsed.error?.reason ?? 'path-invalid', message: parsed.error?.message ?? 'invalid WinUSB interface path' };
    }
    const parsedVid = normalizeHexId(parsed.value.vendorId);
    const parsedPid = normalizeHexId(parsed.value.productId);
    if (parsedVid !== SKYLIGHT_DEVICE.vendorId || parsedPid !== SKYLIGHT_DEVICE.productId) {
      return { ok: false, reason: 'path-vid-pid-mismatch', message: 'interface path VID/PID does not match 1209:0001' };
    }
  } else {
    return { ok: false, reason: 'path-missing', message: 'WinUSB interface path is required' };
  }
  const if5Path = pathRaw;
  const guidRaw = raw.interfaceGuid ?? raw.interface_guid ?? null;
  if (guidRaw !== null && String(guidRaw).replace(/[{}]/g, '').toLowerCase() !== SKYLIGHT_DEVICE.interfaceGuid) {
    return { ok: false, reason: 'interface-guid-mismatch', message: 'interface GUID does not match Skylight Control' };
  }
  const deviceRef = `skylight-probe:${serialNumber}`;
  const parentDeviceId = typeof raw.parentDeviceId === 'string' && raw.parentDeviceId.trim() !== ''
    ? raw.parentDeviceId.trim()
    : `USB\\VID_1209&PID_0001\\${serialNumber}`;
  const descriptors = Array.isArray(raw.descriptions) ? raw.descriptions.map(String) : [];
  return {
    ok: true,
    device: Object.freeze({
      deviceRef,
      stableId: deviceRef,
      profile: 'SkylightProbe_U5',
      profiles: Object.freeze(['SkylightProbe_U5']),
      serialNumber,
      vendorId: SKYLIGHT_DEVICE.vendorId,
      productId: SKYLIGHT_DEVICE.productId,
      interfaceNumber: SKYLIGHT_DEVICE.interfaceNumber,
      interfaceClass: SKYLIGHT_DEVICE.interfaceClass,
      interfaceGuid: SKYLIGHT_DEVICE.interfaceGuid,
      path: if5Path,
      if5Path,
      if0Path: typeof raw.if0Path === 'string' && raw.if0Path.trim() !== '' ? raw.if0Path.trim() : null,
      cdcParent: typeof raw.cdcParent === 'string' && raw.cdcParent.trim() !== ''
        ? raw.cdcParent.trim()
        : (typeof raw.cdcPath === 'string' && raw.cdcPath.trim() !== '' ? raw.cdcPath.trim() : null),
      cdcPath: typeof raw.cdcPath === 'string' && raw.cdcPath.trim() !== '' ? raw.cdcPath.trim() : null,
      parentDeviceId,
      containerId: typeof raw.containerId === 'string' && raw.containerId.trim() !== '' ? raw.containerId.trim() : null,
      endpoints: Object.freeze(endpoints.map((entry) => Object.freeze(entry))),
      speed: Number.isInteger(raw.speed) ? raw.speed : null,
      matchedProfile: 'SkylightProbe_U5',
      descriptions: descriptors,
    }),
  };
}

/**
 * Resolve exactly one probe. Multiple matches without a selector, or any
 * observation lacking a valid serial number, is fail-closed (never pick first).
 */
export function resolveLogicDevice(rawDevices, selector = {}) {
  const list = Array.isArray(rawDevices) ? rawDevices : [];
  if (list.length === 0) {
    return logicError(LOGIC_ERROR_CODES.DEVICE_UNKNOWN, 'no Skylight Probe U5 device found', {
        reason: 'no-device',
      });
  }
  const devices = [];
  const invalid = [];
  for (const raw of list) {
    const normalized = normalizeLogicDevice(raw);
    if (normalized.ok === true) devices.push(normalized.device);
    else invalid.push(normalized);
  }
  const select = {};
  for (const key of ['deviceRef', 'stableId', 'serialNumber', 'path', 'if5Path']) {
    if (selector[key] !== undefined && selector[key] !== null) select[key] = String(selector[key]).trim();
  }
  const hasSelector = Object.keys(select).length > 0;
  if (!hasSelector && invalid.length > 0) {
    return logicError(LOGIC_ERROR_CODES.DEVICE_UNKNOWN, 'probe enumeration includes an unidentifiable device (fail-closed)', {
        reason: invalid[0].reason,
        detail: invalid[0].message,
        invalidCount: invalid.length,
      });
  }
  let matched = devices;
  if (hasSelector) {
    matched = devices.filter((device) => {
      if (select.deviceRef !== undefined && device.deviceRef.toUpperCase() !== select.deviceRef.toUpperCase()) return false;
      if (select.stableId !== undefined && device.stableId.toUpperCase() !== select.stableId.toUpperCase()) return false;
      if (select.serialNumber !== undefined && device.serialNumber !== select.serialNumber.toUpperCase()) return false;
      if (select.path !== undefined && device.path.toUpperCase() !== select.path.toUpperCase()) return false;
      if (select.if5Path !== undefined && device.if5Path.toUpperCase() !== select.if5Path.toUpperCase()) return false;
      return true;
    });
  }
  if (matched.length === 0) {
    return logicError(LOGIC_ERROR_CODES.DEVICE_UNKNOWN, 'no Skylight Probe U5 matches the selector', {
        reason: invalid.length > 0 ? invalid[0].reason : 'selector-no-match',
        invalidCount: invalid.length,
      });
  }
  if (matched.length > 1) {
    return logicError(LOGIC_ERROR_CODES.DEVICE_AMBIGUOUS, 'multiple Skylight Probe U5 devices match; select by serial/deviceRef', {
        reason: 'multiple-matches',
        count: matched.length,
        deviceRefs: matched.map((device) => device.deviceRef),
      });
  }
  return { ok: true, device: matched[0] };
}

export function sideEffectsForWidth(width) {
  const width16 = width === LA_WIDTH_16;
  return {
    width,
    targetReset: width16,
    com23Disabled: width16,
    com23Path: width16 ? 'COM23' : null,
    usart2Disabled: width16,
    pb2TargetResetPullLow: width16,
    note: width16
      ? '16-bit capture closes USART2 (COM23) and pulls PB2 open-drain low to assert CN9 target nRESET for ~100us; the target may reset and emit boot logs on COM23'
      : '8-bit capture uses D0..D7 only and does not touch PB2/USART2/COM23',
  };
}

export function createSkyAdapter() {
  const profile = SKYLIGHT_PROFILE;
  return {
    profile,
    normalizeDevice: normalizeLogicDevice,
    matchesDevice(raw) {
      const normalized = normalizeLogicDevice(raw);
      return normalized.ok === true;
    },
    resolveDevice(rawDevices, selector) {
      return resolveLogicDevice(rawDevices, selector);
    },
    validateConfig(config) {
      return validateLaConfig(config);
    },
    encodeConfig(config) {
      return encodeLaConfig(config);
    },
    configBytes(config) {
      const checked = validateLaConfig(config);
      return checked.ok === true ? checked.config.bytes : null;
    },
    encodeReadBurst(offset, len) {
      return encodeLaReadBurst(offset, len);
    },
    decodeReadBurst(payload) {
      return decodeLaReadBurst(payload);
    },
    validateReadBurst(request) {
      return validateReadBurstHost(request);
    },
    readBurstPlan({ offset, len, width, state, capturedBytes }) {
      if (state !== LA_STATE.BURST_DONE && state !== LA_STATE.STREAM_STOPPED) {
        return logicError(LOGIC_ERROR_CODES.STATE_UNKNOWN, 'READ_BURST is only allowed after burst_done or stream_stopped', {
            reason: 'read-state-not-allowed',
            state,
          });
      }
      const valid = validateReadBurstHost({ offset, len, width });
      if (valid.ok !== true) {
        return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `invalid READ_BURST range: ${valid.reason}`, {
            reason: valid.reason,
            offset,
            len,
            width,
          });
      }
      if (offset >= capturedBytes) {
        return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'READ_BURST offset is at or past bytes_captured', {
            reason: 'offset-past-captured',
            offset,
            capturedBytes,
          });
      }
      const available = capturedBytes - offset;
      const expectedTotal = Math.min(len, available);
      return {
        ok: true,
        offset,
        len,
        available,
        expectedTotal,
        truncated: expectedTotal < len,
        truncatedBytes: len - expectedTotal,
      };
    },
    classifyReadBurstResult(request) {
      return classifyReadBurstResult(request);
    },
    buildRequest(opcode, seq, payload) {
      return buildSky1Request(opcode, seq, payload);
    },
    buildConfigRequest(seq, config) {
      return buildSky1Request(SKY_OPCODES.LA_CONFIG, seq, encodeLaConfig(config));
    },
    buildStartBurstRequest(seq) {
      return buildSky1Request(SKY_OPCODES.LA_START_BURST, seq, new Uint8Array(0));
    },
    buildStartStreamRequest(seq) {
      return buildSky1Request(SKY_OPCODES.LA_START_STREAM, seq, new Uint8Array(0));
    },
    buildStopRequest(seq) {
      return buildSky1Request(SKY_OPCODES.LA_STOP, seq, new Uint8Array(0));
    },
    buildStatusRequest(seq) {
      return buildSky1Request(SKY_OPCODES.LA_STATUS, seq, new Uint8Array(0));
    },
    buildReadBurstRequest(seq, offset, len) {
      return buildSky1Request(SKY_OPCODES.LA_READ_BURST, seq, encodeLaReadBurst(offset, len));
    },
    decodeResponse(frame, expected = {}) {
      return decodeSky1Response(frame, expected);
    },
    decodeStatus(body) {
      return decodeLaStatus(body);
    },
    encodeStatus(status) {
      return encodeLaStatus(status);
    },
    decodeHelloCaps(body) {
      return decodeHelloCaps(body);
    },
    decodeControlStatus(body) {
      return decodeControlStatus(body);
    },
    statusError(opcode, status, extra = {}) {
      return firmwareStatusError(opcode, status, extra);
    },
    sideEffects(width) {
      return sideEffectsForWidth(width);
    },
    limits: Object.freeze({ maxCaptureBytes: LA_BUF_LEN }),
  };
}

export const SKY_ADAPTER = createSkyAdapter();
export const DEFAULT_LOGIC_ADAPTER = SKY_ADAPTER;
export { SKY_STATUS };
