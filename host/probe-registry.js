/**
 * 探针发现契约（L1，纯数据/校验/注册表，不启动进程、不打开串口、不调用 PnP）。
 *
 * 只落地当前真实存在的 ESP32-S3 USB-Serial/JTAG 探针（transport=usb-serial,
 * protocol=esp-usb-jtag, VID=303A, PID=1001, serial=MAC）。其它 transport/protocol
 * 没有真实实现，不在这里预造空适配器或空枚举。
 *
 * 探针层刻意拆开四件事：
 * - 发现候选：`discoveryProbeDescriptorOf(raw)` 把现有 discovery 形状归一为描述符；
 * - 物理唯一身份：`physicalIdOf` 以 vid/pid/serial 生成稳定物理键，`resolvePhysical`
 *   与 `selectUniqueCandidates` 对缺失/不完整/多候选一律结构化拒绝，禁止猜首个；
 * - 稳定 probeRef：与物理身份分开登记，缺省沿用现有 `usb-serial:<path>`；
 * - 接口能力：描述符只声明当前协议真实具备的 serial/jtag 能力。
 *
 * 本模块不改变现有 `debug-probe-pnp.js` / `debug-tool-service.js` 的对外错误形状：
 * 服务层仍把这里的结构化失败映射为既有 MCP 错误信封；本模块提供通用 reason。
 */

import { failure } from './operation-result.js';

export const PROBE_TRANSPORT_USB_SERIAL = 'usb-serial';
export const PROBE_PROTOCOL_ESP_USB_JTAG = 'esp-usb-jtag';
export const ESP_USB_JTAG_VENDOR_ID = '303A';
export const ESP_USB_JTAG_PRODUCT_ID = '1001';

/** 当前仅有真实实现的传输/协议；未知值结构化拒绝，不预造其它硬件。 */
export const PROBE_TRANSPORT_IDS = Object.freeze([PROBE_TRANSPORT_USB_SERIAL]);
export const PROBE_PROTOCOL_IDS = Object.freeze([PROBE_PROTOCOL_ESP_USB_JTAG]);
export const PROBE_IDENTITY_SOURCES = Object.freeze([
  'usb-serial-number',
  'windows-pnp-composite-parent-mac',
]);
export const PROBE_CAPABILITY_VALUES = Object.freeze(['serial', 'jtag']);

export const PROBE_DESCRIPTOR_FIELDS = Object.freeze([
  'probeRef',
  'transport',
  'protocol',
  'vid',
  'pid',
  'serial',
  'locator',
  'identitySource',
  'capabilities',
]);

export const MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const USB_VID_PID_PATTERN = /^[0-9A-Fa-f]{4}$/;
const PROBE_REF_PATTERN = /^[^\u0000-\u001f\u007f]{1,512}$/;
const USB_JTAG_LOCATOR_PATTERN = /^usb-jtag:\/\/([0-9A-Fa-f]{4}):([0-9A-Fa-f]{4})\/([^/?#\s]+)$/i;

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
export function physicalIdOf({ vid = null, pid = null, serial = null } = {}) {
  const vendor = upperOf(vid);
  const product = upperOf(pid);
  const serialText = upperOf(serial);
  if (vendor === null || product === null || serialText === null) return null;
  if (!USB_VID_PID_PATTERN.test(vendor) || !USB_VID_PID_PATTERN.test(product)) return null;
  if (!MAC_PATTERN.test(serialText)) return null;
  return `usb:${vendor}:${product}:${serialText}`;
}

function validateProbeDescriptor(input) {
  if (!isPlainObject(input)) {
    return { ok: false, code: 'probe/invalid', reason: 'invalid-descriptor', message: 'probe descriptor must be an object' };
  }
  const probeRef = textOf(input.probeRef);
  if (probeRef === null || !PROBE_REF_PATTERN.test(probeRef)) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor requires a non-empty stable probeRef',
      details: { field: 'probeRef' },
    };
  }
  if (textOf(input.transport) === null) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor requires transport',
      details: { field: 'transport', probeRef },
    };
  }
  const transport = input.transport.trim();
  if (!PROBE_TRANSPORT_IDS.includes(transport)) {
    return {
      ok: false,
      code: 'probe/unsupported-transport',
      reason: 'unsupported-probe-transport',
      message: `unsupported probe transport ${transport}`,
      details: { field: 'transport', probeRef, transport, supported: [...PROBE_TRANSPORT_IDS] },
    };
  }
  if (textOf(input.protocol) === null) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor requires protocol',
      details: { field: 'protocol', probeRef },
    };
  }
  const protocol = input.protocol.trim();
  if (!PROBE_PROTOCOL_IDS.includes(protocol)) {
    return {
      ok: false,
      code: 'probe/unsupported-protocol',
      reason: 'unsupported-probe-protocol',
      message: `unsupported probe protocol ${protocol}`,
      details: { field: 'protocol', probeRef, protocol, supported: [...PROBE_PROTOCOL_IDS] },
    };
  }
  const rawVid = input.vid ?? input.vendorId;
  const rawPid = input.pid ?? input.productId;
  const vid = upperOf(rawVid);
  const pid = upperOf(rawPid);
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
  if (vid !== ESP_USB_JTAG_VENDOR_ID || pid !== ESP_USB_JTAG_PRODUCT_ID) {
    return {
      ok: false,
      code: 'probe/unsupported-device',
      reason: 'unsupported-probe-identity',
      message: `unsupported probe VID/PID ${vid}:${pid}; only ${ESP_USB_JTAG_VENDOR_ID}:${ESP_USB_JTAG_PRODUCT_ID} is registered`,
      details: {
        field: 'vid/pid',
        probeRef,
        vid,
        pid,
        supported: { vid: ESP_USB_JTAG_VENDOR_ID, pid: ESP_USB_JTAG_PRODUCT_ID },
      },
    };
  }
  const rawSerial = input.serial ?? input.serialNumber ?? input.mac;
  const serial = upperOf(rawSerial);
  if (serial === null || !MAC_PATTERN.test(serial)) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: 'probe descriptor serial must be a colon-separated MAC address',
      details: { field: 'serial', probeRef, protocol },
    };
  }
  let capabilities = { serial: true, jtag: true };
  if (input.capabilities !== undefined && input.capabilities !== null) {
    if (!isPlainObject(input.capabilities)) {
      return {
        ok: false,
        code: 'probe/invalid',
        reason: 'invalid-descriptor',
        message: 'probe descriptor capabilities must be an object',
        details: { field: 'capabilities', probeRef },
      };
    }
    if (Object.keys(input.capabilities).some((key) => !PROBE_CAPABILITY_VALUES.includes(key))) {
      return {
        ok: false,
        code: 'probe/invalid',
        reason: 'invalid-descriptor',
        message: `probe descriptor capabilities must only contain ${PROBE_CAPABILITY_VALUES.join(', ')}`,
        details: { field: 'capabilities', probeRef },
      };
    }
    capabilities = {
      serial: input.capabilities.serial !== false,
      jtag: input.capabilities.jtag !== false,
    };
  }
  const locator = textOf(input.locator);
  const identitySource = textOf(input.identitySource);
  if (identitySource !== null && !PROBE_IDENTITY_SOURCES.includes(identitySource)) {
    return {
      ok: false,
      code: 'probe/invalid',
      reason: 'invalid-descriptor',
      message: `unsupported probe identitySource ${identitySource}`,
      details: { field: 'identitySource', probeRef, identitySource },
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
      physicalId: physicalIdOf({ vid, pid, serial }),
      locator,
      identitySource,
      capabilities: Object.freeze({ ...capabilities }),
    }),
  };
}

/** 返回 null 表示描述符合法，否则返回可读错误（与 flashBackendProblem 同风格）。 */
export function probeDescriptorProblem(input) {
  const checked = validateProbeDescriptor(input);
  return checked.ok ? null : checked.message;
}

export function assertProbeDescriptor(input) {
  const checked = validateProbeDescriptor(input);
  if (!checked.ok) {
    throw descriptorError(checked.code, checked.reason, checked.message, {
      ...(checked.details ?? {}),
      reason: checked.reason,
    });
  }
  return checked.value;
}

/** 归一化描述符；失败返回结构化结果（含 message/code/reason/details）。 */
export function normalizeProbeDescriptor(input) {
  const checked = validateProbeDescriptor(input);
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

function descriptorInputFromRaw(raw) {
  if (!isPlainObject(raw)) return null;
  let vid = raw.vid ?? raw.vendorId ?? null;
  let pid = raw.pid ?? raw.productId ?? null;
  let serial = raw.serial ?? raw.serialNumber ?? raw.mac ?? null;
  const locator = textOf(raw.locator);
  if ((vid === null || pid === null || serial === null || !MAC_PATTERN.test(String(serial)))
    && locator !== null) {
    const match = USB_JTAG_LOCATOR_PATTERN.exec(locator);
    if (match !== null) {
      vid ??= match[1];
      pid ??= match[2];
      serial ??= match[3];
    }
  }
  const jtagKnown = raw.jtagInterfaceId !== undefined && raw.jtagInterfaceId !== null
    && textOf(raw.jtagInterfaceId) !== null;
  const capabilities = isPlainObject(raw.capabilities)
    ? raw.capabilities
    : { serial: true, jtag: true };
  return {
    probeRef: raw.probeRef,
    transport: raw.transport ?? PROBE_TRANSPORT_USB_SERIAL,
    protocol: raw.protocol ?? PROBE_PROTOCOL_ESP_USB_JTAG,
    vid,
    pid,
    serial,
    locator: locator ?? null,
    identitySource: raw.identitySource ?? null,
    capabilities: jtagKnown ? { ...capabilities, jtag: true } : capabilities,
  };
}

/**
 * 把现有 discovery 形状（`usb-serial:<path>` / `usb-jtag://303A:1001/<MAC>`）归一为
 * 探针描述符。与 `normalizeProbeDescriptor` 一样对不完整/未知值返回结构化失败。
 */
export function discoveryProbeDescriptorOf(raw) {
  const input = descriptorInputFromRaw(raw);
  if (input === null) {
    return {
      ok: false,
      message: 'probe candidate must be an object',
      code: 'probe/invalid',
      reason: 'invalid-descriptor',
      details: { reason: 'invalid-descriptor' },
    };
  }
  return normalizeProbeDescriptor(input);
}

function throwIfInvalid(checked) {
  if (!checked.ok) {
    throw descriptorError(checked.code, checked.reason, checked.message, checked.details ?? {});
  }
  return checked.value;
}

/**
 * 探针注册表：probeRef 与物理身份都必须严格唯一。
 *
 * - `register` 遇到非法描述符/重复 probeRef/重复物理身份直接抛带 code/reason/details
 *   的 TypeError（与 flash 后端注册表同风格，不静默覆盖、不选首个）；
 * - `resolve`/`resolvePhysical`/`selectUniqueCandidates` 返回结构化失败信封。
 */
export class ProbeRegistry {
  #byRef = new Map();
  #byPhysicalId = new Map();

  constructor(initialProbes = []) {
    if (!Array.isArray(initialProbes)) throw new TypeError('initialProbes must be an array');
    for (const probe of initialProbes) this.register(probe);
  }

  register(probe) {
    const descriptor = assertProbeDescriptor(probe);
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

  get(probeRef) {
    if (typeof probeRef !== 'string') return null;
    return this.#byRef.get(probeRef.trim()) ?? null;
  }

  has(probeRef) {
    return this.get(probeRef) !== null;
  }

  list() {
    return [...this.#byRef.values()];
  }

  resolve({ probeRef = null } = {}) {
    const ref = textOf(probeRef);
    if (ref === null) {
      return contractFailure('probe/identity-incomplete', 'probe-identity-incomplete',
        'probeRef is required to resolve a probe', { field: 'probeRef' });
    }
    const found = this.#byRef.get(ref);
    if (found === undefined) {
      return contractFailure('probe/not-found', 'probe-not-found',
        `probe ${ref} is not registered`, { probeRef: ref });
    }
    return { ok: true, probe: found };
  }

  resolvePhysical({ vid = null, pid = null, serial = null } = {}) {
    const physicalId = physicalIdOf({ vid, pid, serial });
    if (physicalId === null) {
      return contractFailure('probe/identity-incomplete', 'probe-identity-incomplete',
        'physical probe identity requires vid, pid and a MAC serial', {
          vid: upperOf(vid),
          pid: upperOf(pid),
          serial: upperOf(serial),
        });
    }
    const matches = this.list().filter((probe) => probe.physicalId === physicalId);
    if (matches.length === 0) {
      return contractFailure('probe/not-found', 'probe-not-found',
        `no probe is registered for physical identity ${physicalId}`, { physicalId });
    }
    if (matches.length > 1) {
      return contractFailure('probe/ambiguous', 'probe-ambiguous',
        `multiple probes match physical identity ${physicalId}`, {
          physicalId,
          probes: matches.map((probe) => probe.probeRef),
        });
    }
    return { ok: true, probe: matches[0] };
  }

  /**
   * 从发现候选中选出唯一物理探针：任一候选不完整/非法即拒绝（不丢弃坏候选后
   * 静默选剩余的第一个）；零候选为 probe-not-found，多候选为 probe-ambiguous。
   */
  selectUniqueCandidates(candidates) {
    if (!Array.isArray(candidates)) {
      return contractFailure('probe/invalid', 'invalid-descriptor',
        'probe candidates must be an array');
    }
    if (candidates.length === 0) {
      return contractFailure('probe/not-found', 'probe-not-found',
        'no probe candidates were discovered');
    }
    const normalized = [];
    const errors = [];
    for (const candidate of candidates) {
      const result = discoveryProbeDescriptorOf(candidate);
      if (!result.ok) {
        errors.push({
          code: result.code,
          reason: result.reason,
          details: result.details ?? { reason: result.reason },
        });
        continue;
      }
      normalized.push(result.value);
    }
    if (errors.length > 0) {
      return contractFailure('probe/identity-incomplete', 'probe-identity-incomplete',
        'probe discovery contains incomplete or unsupported candidates; refusing to guess', {
          errors,
          candidates: candidates.length,
        });
    }
    if (normalized.length > 1) {
      return contractFailure('probe/ambiguous', 'probe-ambiguous',
        `multiple probe candidates were discovered (${normalized.length}); refusing to pick the first`, {
          candidates: normalized.map((probe) => probe.probeRef),
          physicalIds: normalized.map((probe) => probe.physicalId),
        });
    }
    return { ok: true, probe: normalized[0] };
  }
}

export function createProbeRegistry(initialProbes = []) {
  return new ProbeRegistry(initialProbes);
}


/** 契约命名别名：描述符校验器（normalize/problem/assert 同源）。 */
export const ProbeDescriptor = Object.freeze({
  normalize: normalizeProbeDescriptor,
  problem: probeDescriptorProblem,
  assert: assertProbeDescriptor,
});
