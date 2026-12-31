/**
 * ESP32-S3 USB-Serial/JTAG 探针注册表（L1，纯数据/校验，不启动进程、不打开串口）。
 *
 * 阶段1只有 ESP32-S3 的具名探针 profile（VID=303A、PID=1001、serial=MAC、
 * transport=usb-serial、protocol=esp-usb-jtag）；注册表按 profile 校验描述符，
 * 不预造其它硬件或空适配器。probeRef 与物理身份（vid/pid/serial）都必须严格唯一：
 * 重复注册直接抛结构化 TypeError，不静默覆盖、不选首个。
 */

import { failure } from './operation-result.js';

export const MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const USB_VID_PID_PATTERN = /^[0-9A-Fa-f]{4}$/;
const USB_JTAG_LOCATOR_PATTERN = /^usb-jtag:\/\/([0-9A-Fa-f]{4}):([0-9A-Fa-f]{4})\/([^/?#\s]+)$/i;

/** 当前唯一真实探针 profile；通用校验只按此 profile，不硬编码在类内部。 */
export const ESP32S3_PROBE_PROFILE = Object.freeze({
  id: 'esp32s3-usb-jtag',
  targetProfileRef: 'esp32s3',
  transport: 'usb-serial',
  protocol: 'esp-usb-jtag',
  vendorId: '303A',
  productId: '1001',
  serialPattern: MAC_PATTERN,
  identitySources: Object.freeze(['usb-serial-number', 'windows-pnp-composite-parent-mac']),
  capabilities: Object.freeze({ serial: true, jtag: true }),
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const upperOf = (value) => {
  const text = textOf(value);
  return text === null ? null : text.toUpperCase();
};

function contractFailure(code, reason, message, details = {}) {
  const body = failure(code, message, { details: { ...details, reason } });
  return {
    ...body,
    error: { ...body.error, reason },
    reason,
  };
}

function descriptorError(code, reason, message, details = {}) {
  const error = new TypeError(message);
  error.code = code;
  error.reason = reason;
  error.details = { ...details, reason };
  return error;
}

/** 物理身份键：vid/pid/serial 三者齐全才生成；serial 统一大写 MAC。 */
export function physicalIdOf({
  vid = null,
  pid = null,
  serial = null,
  profile = ESP32S3_PROBE_PROFILE,
} = {}) {
  const vendor = upperOf(vid);
  const product = upperOf(pid);
  const serialText = upperOf(serial);
  if (vendor === null || product === null || serialText === null) return null;
  if (!USB_VID_PID_PATTERN.test(vendor) || !USB_VID_PID_PATTERN.test(product)) return null;
  if (!profile.serialPattern.test(serialText)) return null;
  return `usb:${vendor}:${product}:${serialText}`;
}

function validateProbeDescriptor(input, profile) {
  if (!isPlainObject(input)) {
    return { ok: false, code: 'probe/invalid', reason: 'invalid-descriptor', message: 'probe descriptor must be an object' };
  }
  const probeRef = textOf(input.probeRef);
  if (probeRef === null) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor requires a non-empty stable probeRef',
      details: { field: 'probeRef' },
    };
  }
  const transport = textOf(input.transport);
  if (transport === null) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor requires transport',
      details: { field: 'transport', probeRef },
    };
  }
  if (transport !== profile.transport) {
    return {
      ok: false,
      code: 'probe/unsupported-transport',
      reason: 'unsupported-probe-transport',
      message: `unsupported probe transport ${transport}`,
      details: { field: 'transport', probeRef, transport, supported: [profile.transport] },
    };
  }
  const protocol = textOf(input.protocol);
  if (protocol === null) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor requires protocol',
      details: { field: 'protocol', probeRef },
    };
  }
  if (protocol !== profile.protocol) {
    return {
      ok: false,
      code: 'probe/unsupported-protocol',
      reason: 'unsupported-probe-protocol',
      message: `unsupported probe protocol ${protocol}`,
      details: { field: 'protocol', probeRef, protocol, supported: [profile.protocol] },
    };
  }
  const vid = upperOf(input.vid ?? input.vendorId);
  const pid = upperOf(input.pid ?? input.productId);
  if (vid === null || !USB_VID_PID_PATTERN.test(vid)) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor requires a 4-hex-digit vid',
      details: { field: 'vid', probeRef, protocol },
    };
  }
  if (pid === null || !USB_VID_PID_PATTERN.test(pid)) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor requires a 4-hex-digit pid',
      details: { field: 'pid', probeRef, protocol },
    };
  }
  if (vid !== profile.vendorId || pid !== profile.productId) {
    return {
      ok: false,
      code: 'probe/unsupported-device',
      reason: 'unsupported-probe-identity',
      message: `unsupported probe VID/PID ${vid}:${pid}; only ${profile.vendorId}:${profile.productId} is registered`,
      details: {
        field: 'vid/pid',
        probeRef,
        vid,
        pid,
        supported: { vid: profile.vendorId, pid: profile.productId },
      },
    };
  }
  const serial = upperOf(input.serial ?? input.serialNumber ?? input.mac);
  if (serial === null || !profile.serialPattern.test(serial)) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor serial must be a colon-separated MAC address',
      details: { field: 'serial', probeRef, protocol },
    };
  }
  return {
    ok: true,
    value: Object.freeze({
      probeRef,
      transport,
      protocol,
      vid,
      pid,
      serial,
      physicalId: physicalIdOf({ vid, pid, serial, profile }),
      capabilities: profile.capabilities,
    }),
  };
}

export function assertProbeDescriptor(input, { profile = ESP32S3_PROBE_PROFILE } = {}) {
  const checked = validateProbeDescriptor(input, profile);
  if (!checked.ok) {
    throw descriptorError(checked.code, checked.reason, checked.message, {
      ...(checked.details ?? {}),
      reason: checked.reason,
    });
  }
  return checked.value;
}

export function normalizeProbeDescriptor(input, { profile = ESP32S3_PROBE_PROFILE } = {}) {
  const checked = validateProbeDescriptor(input, profile);
  if (!checked.ok) {
    return {
      ok: false,
      message: checked.message,
      code: checked.code,
      reason: checked.reason,
      details: { ...(checked.details ?? {}), reason: checked.reason },
    };
  }
  return { ok: true, value: checked.value };
}

function descriptorInputFromRaw(raw, profile) {
  if (!isPlainObject(raw)) return null;
  let vid = raw.vid ?? raw.vendorId ?? null;
  let pid = raw.pid ?? raw.productId ?? null;
  let serial = raw.serial ?? raw.serialNumber ?? raw.mac ?? null;
  const locator = textOf(raw.locator) ?? textOf(raw.locator?.path);
  if ((vid === null || pid === null || serial === null || !profile.serialPattern.test(String(serial)))
    && locator !== null) {
    const match = USB_JTAG_LOCATOR_PATTERN.exec(locator);
    if (match !== null) {
      vid ??= match[1];
      pid ??= match[2];
      serial ??= match[3];
    }
  }
  return {
    probeRef: raw.probeRef,
    transport: raw.transport ?? profile.transport,
    protocol: raw.protocol ?? profile.protocol,
    vid,
    pid,
    serial,
  };
}

/** 把现有 discovery 形状归一为当前具名 profile 的描述符。 */
export function discoveryProbeDescriptorOf(raw, { profile = ESP32S3_PROBE_PROFILE } = {}) {
  const input = descriptorInputFromRaw(raw, profile);
  if (input === null) return contractFailure('probe/invalid', 'invalid-descriptor', 'probe candidate must be an object');
  return normalizeProbeDescriptor(input, { profile });
}

/**
 * 探针注册表：probeRef 与物理身份都必须严格唯一。所有 register/list 均按构造时给出的
 * profile 校验；重复注册抛带 code/reason/details 的 TypeError。
 */
export class ProbeRegistry {
  #profile;
  #byRef = new Map();
  #byPhysicalId = new Map();

  constructor(initialProbes = [], { profile = ESP32S3_PROBE_PROFILE } = {}) {
    if (!Array.isArray(initialProbes)) throw new TypeError('initialProbes must be an array');
    if (!isPlainObject(profile) || textOf(profile.id) === null
      || textOf(profile.transport) === null || textOf(profile.protocol) === null
      || !USB_VID_PID_PATTERN.test(profile.vendorId ?? '')
      || !USB_VID_PID_PATTERN.test(profile.productId ?? '')
      || !(profile.serialPattern instanceof RegExp)
      || !isPlainObject(profile.capabilities)) {
      throw new TypeError('probe registry requires a valid named probe profile');
    }
    this.#profile = profile;
    for (const probe of initialProbes) this.register(probe);
  }

  register(probe) {
    const descriptor = assertProbeDescriptor(probe, { profile: this.#profile });
    if (this.#byRef.has(descriptor.probeRef)) {
      throw descriptorError('probe/duplicate', 'duplicate-probe',
        `probe already registered: ${descriptor.probeRef}`,
        { probeRef: descriptor.probeRef, physicalId: descriptor.physicalId });
    }
    const existingRef = this.#byPhysicalId.get(descriptor.physicalId);
    if (existingRef !== undefined) {
      throw descriptorError('probe/duplicate', 'duplicate-physical-identity',
        `physical probe ${descriptor.physicalId} is already registered as ${existingRef}`,
        {
          probeRef: descriptor.probeRef,
          existingProbeRef: existingRef,
          physicalId: descriptor.physicalId,
        });
    }
    this.#byRef.set(descriptor.probeRef, descriptor);
    this.#byPhysicalId.set(descriptor.physicalId, descriptor.probeRef);
    return descriptor;
  }

  list() {
    return [...this.#byRef.values()];
  }
}

export function createProbeRegistry(initialProbes = [], options = {}) {
  return new ProbeRegistry(initialProbes, options);
}
