/**
 * 探针注册表（L1，纯数据/校验，不启动进程、不打开串口、不枚举真实 USB）。
 *
 * 阶段1：ESP32-S3 具名 profile（VID=303A、PID=1001、serial=MAC、
 * transport=usb-serial、protocol=esp-usb-jtag）。
 * 阶段2：通用 CMSIS-DAP v2 (WinUSB) 具名 profile（标准 1209:0001，支持配置化
 * VID/PID 白名单 + 序列号绑定；transport=winusb、protocol=cmsis-dap-v2）。
 * 注册表按 profile 校验描述符，不预造其它硬件或空适配器。probeRef 与物理身份
 * （vid/pid/serial）都必须严格唯一：重复注册直接抛结构化 TypeError，不静默覆盖、
 * 不选首个；VID/PID 白名单只做候选筛选，不参与也不降低唯一性判定。
 */

import { failure } from './operation-result.js';

export const MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const USB_VID_PID_PATTERN = /^[0-9A-Fa-f]{4}$/;
const USB_JTAG_LOCATOR_PATTERN = /^usb-jtag:\/\/([0-9A-Fa-f]{4}):([0-9A-Fa-f]{4})\/([^/?#\s]+)$/i;
const PROBE_REF_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const upperOf = (value) => {
  const text = textOf(value);
  return text === null ? null : text.toUpperCase();
};

export const CMSIS_DAP_V2_TRANSPORT = 'winusb';
export const CMSIS_DAP_V2_PROTOCOL = 'cmsis-dap-v2';
export const CMSIS_DAP_V2_STANDARD_VENDOR_ID = '1209';
export const CMSIS_DAP_V2_STANDARD_PRODUCT_ID = '0001';
/** CMSIS-DAP 唯一序列号：只接受可见 ASCII 标识符，拒绝空串/空白/路径分隔符与控制字符。 */
export const CMSIS_DAP_V2_SERIAL_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** 候选/描述符不得注入能力字段：能力只能由具名 profile 声明，避免设备侧自报降级或放大权限。 */
export const INJECTED_PROBE_CAPABILITY_FIELDS = Object.freeze([
  'capabilities',
  'capability',
  'caps',
  'dapCapabilities',
  'dapInfo',
  'dapProtocolVersion',
  'dapVersion',
  'features',
  'protocolVersion',
]);

/** 当前唯一 ESP32-S3 真实探针 profile；通用校验只按 profile，不硬编码在类内部。 */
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

export function injectedCapabilityFieldOf(input) {
  if (!isPlainObject(input)) return null;
  for (const field of INJECTED_PROBE_CAPABILITY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, field) && input[field] !== undefined) return field;
  }
  return null;
}

function sameCapabilities(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key]);
}

function normalizeVidPidPair(pair, { field = 'vidPidWhitelist' } = {}) {
  let vendorId = null;
  let productId = null;
  if (typeof pair === 'string') {
    const match = /^([0-9A-Fa-f]{4}):([0-9A-Fa-f]{4})$/.exec(pair.trim());
    if (match === null) throw new TypeError(`${field} entry must be a 4-hex VID:PID pair`);
    vendorId = match[1].toUpperCase();
    productId = match[2].toUpperCase();
  } else if (isPlainObject(pair)) {
    vendorId = upperOf(pair.vendorId ?? pair.vid);
    productId = upperOf(pair.productId ?? pair.pid);
  }
  if (vendorId === null || productId === null
    || !USB_VID_PID_PATTERN.test(vendorId) || !USB_VID_PID_PATTERN.test(productId)) {
    throw new TypeError(`${field} entry requires 4-hex-digit vid and pid`);
  }
  return { vendorId, productId };
}

function normalizeVidPidWhitelist(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError('vidPidWhitelist must be a non-empty array');
  }
  const unique = [];
  const seen = new Set();
  for (const entry of list) {
    const pair = normalizeVidPidPair(entry);
    const key = `${pair.vendorId}:${pair.productId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(Object.freeze(pair));
  }
  return Object.freeze(unique);
}

/**
 * 构造 CMSIS-DAP v2 (WinUSB) profile。默认标准 1209:0001；可用 `vendorId/productId`
 * 覆盖单对，或用 `vidPidWhitelist` 配置多对（字符串 "VVVV:PPPP" 或 {vid,pid}/{vendorId,productId}）。
 * 白名单只用于候选筛选，物理唯一性仍由序列号 + 路径冲突统计决定。
 */
export function createCmsisDapV2ProbeProfile({
  vendorId = CMSIS_DAP_V2_STANDARD_VENDOR_ID,
  productId = CMSIS_DAP_V2_STANDARD_PRODUCT_ID,
  vidPidWhitelist = undefined,
} = {}) {
  let whitelist;
  if (vidPidWhitelist !== undefined) {
    whitelist = normalizeVidPidWhitelist(vidPidWhitelist);
  } else {
    const pair = normalizeVidPidPair({ vendorId, productId }, { field: 'vendorId/productId' });
    whitelist = Object.freeze([Object.freeze(pair)]);
  }
  return Object.freeze({
    id: 'cmsis-dap-v2-winusb',
    transport: CMSIS_DAP_V2_TRANSPORT,
    protocol: CMSIS_DAP_V2_PROTOCOL,
    vendorId: whitelist[0].vendorId,
    productId: whitelist[0].productId,
    vidPidWhitelist: whitelist,
    serialPattern: CMSIS_DAP_V2_SERIAL_PATTERN,
    identitySources: Object.freeze(['winusb-serial-number', 'winusb-device-path']),
    capabilities: Object.freeze({ swd: true, jtag: true }),
    rejectInjectedCapabilities: true,
  });
}

/** 通用 CMSIS-DAP v2 (WinUSB) 标准 profile（1209:0001）。 */
export const CMSIS_DAP_V2_PROBE_PROFILE = createCmsisDapV2ProbeProfile();

export function probeProfileVidPidWhitelist(profile) {
  if (Array.isArray(profile?.vidPidWhitelist) && profile.vidPidWhitelist.length > 0) {
    return profile.vidPidWhitelist;
  }
  return [{ vendorId: upperOf(profile?.vendorId), productId: upperOf(profile?.productId) }];
}

export function probeProfileAllowsVidPid(profile, vid, pid) {
  const vendor = upperOf(vid);
  const product = upperOf(pid);
  if (vendor === null || product === null) return false;
  return probeProfileVidPidWhitelist(profile)
    .some((pair) => upperOf(pair.vendorId ?? pair.vid) === vendor && upperOf(pair.productId ?? pair.pid) === product);
}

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
  if (profile.rejectInjectedCapabilities === true) {
    const field = injectedCapabilityFieldOf(input);
    // 归一化后的描述符自带 profile 冻结能力；仅允许与 profile 完全一致的 capabilities 透传，
    // 任何试图改写/新增能力字段的输入（含 caps/dapInfo/protocolVersion）一律拒绝。
    const exactProfileCapabilities = field === 'capabilities'
      && sameCapabilities(input.capabilities, profile.capabilities);
    if (field !== null && !exactProfileCapabilities) {
      return {
        ok: false,
        code: 'probe/capability-injected',
        reason: 'injected-probe-capability',
        message: `probe descriptor must not inject capability field ${field}`,
        details: { field },
      };
    }
  }
  const probeRef = textOf(input.probeRef);
  if (probeRef === null || PROBE_REF_CONTROL_PATTERN.test(probeRef)) {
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
  if (!probeProfileAllowsVidPid(profile, vid, pid)) {
    const whitelist = probeProfileVidPidWhitelist(profile);
    const supported = whitelist.length === 1
      ? { vid: whitelist[0].vendorId, pid: whitelist[0].productId }
      : whitelist.map((pair) => ({ vid: pair.vendorId, pid: pair.productId }));
    const supportedText = whitelist.length === 1
      ? `${whitelist[0].vendorId}:${whitelist[0].productId}`
      : whitelist.map((pair) => `${pair.vendorId}:${pair.productId}`).join(', ');
    return {
      ok: false,
      code: 'probe/unsupported-device',
      reason: 'unsupported-probe-identity',
      message: `unsupported probe VID/PID ${vid}:${pid}; only ${supportedText} is registered`,
      details: {
        field: 'vid/pid',
        probeRef,
        vid,
        pid,
        supported,
      },
    };
  }
  const rawSerial = input.serial ?? input.serialNumber ?? input.mac;
  const serial = upperOf(rawSerial);
  const paddedSerial = typeof rawSerial === 'string' && rawSerial !== rawSerial.trim();
  if (serial === null || paddedSerial || !profile.serialPattern.test(serial)) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: profile.protocol === CMSIS_DAP_V2_PROTOCOL
        ? 'probe descriptor serial must be a non-empty CMSIS-DAP serial number'
        : 'probe descriptor serial must be a colon-separated MAC address',
      details: { field: 'serial', probeRef, protocol },
    };
  }
  const locator = textOf(input.locator);
  if (locator !== null && PROBE_REF_CONTROL_PATTERN.test(locator)) {
    return {
      ok: false,
      code: 'probe/invalid-path',
      reason: 'probe-locator-invalid',
      message: 'probe descriptor locator contains control characters',
      details: { field: 'locator', probeRef, protocol },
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
      ...(locator === null ? {} : { locator }),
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
    const whitelist = isPlainObject(profile) ? probeProfileVidPidWhitelist(profile) : [];
    if (!isPlainObject(profile) || textOf(profile.id) === null
      || textOf(profile.transport) === null || textOf(profile.protocol) === null
      || whitelist.length === 0
      || whitelist.some((pair) => !USB_VID_PID_PATTERN.test(pair.vendorId ?? '')
        || !USB_VID_PID_PATTERN.test(pair.productId ?? ''))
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
