/**
 * 通用 CMSIS-DAP v2 (WinUSB) 探针枚举与严格物理唯一绑定（L1，纯数据/校验）。
 *
 * 约束与责任划分：
 * - 只接受注入的设备 provider（或直接传入候选数组）；本模块不 import serialport、
 *   不启动子进程、不调用任何原生 USB/WinUSB 枚举入口，也不创建调试适配器。
 *   未注入 provider 时 fail closed 返回结构化错误，绝不猜测或偷跑真实枚举。
 * - provider 前置条件（必须由真实 WinUSB/USB 描述符证据满足，本层只校验证据字段）：
 *   * `serialSource: 'usb-device-descriptor'` 且 `serialStable: true`：序列号必须从真实
 *     USB 设备描述符读取且跨重新枚举稳定，禁止使用路径实例片段或动态序列号；
 *   * `speed` / `maxPacketSize` 必须匹配 profile.requiredUsbFacts（标准 1209:0001 为
 *     High Speed speed=3、MPS=512），缺失或不匹配 fail closed；
 *   * DAP_Info protocol/caps 属于后续协议层实测，不从枚举 provider 注入，能力字段一律拒绝。
 * - WinUSB 设备路径必须严格符合实际接口形态（含允许的 MI 与 USB 接口 GUID、安全实例字符集），
 *   序列号必须由 provider 显式给出；绝不从路径实例段猜测序列号。
 * - 完整候选集冲突统计与候选最终接受/过滤分离：只要候选暴露可解析路径键或显式序列号，
 *   即使它随后因能力注入/身份不一致/序列号别名或格式/非白名单被拒绝，也纳入路径与序列号
 *   冲突统计；路径别名、重复路径、同序列号多路径/多接口、跨 VID/PID 重复序列号一律把
 *   所有相关候选结构化拒绝，不选首个、不依赖遍历顺序。
 */

import {
  CMSIS_DAP_V2_PROBE_PROFILE,
  assertCmsisDapV2Profile,
  cmsisDapV2ProbeRefOf,
  createProbeRegistry,
  injectedCapabilityFieldsOf,
  physicalIdOf,
  probeProfileAllowsVidPid,
} from './probe-registry.js';
import { parseWinUsbInterfacePath } from './winusb-device-path.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const present = (object, key) => hasOwn(object, key) && object[key] !== undefined;
const upperOfText = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim().toUpperCase() : null);

const PATH_FIELDS = Object.freeze(['path', 'devicePath', 'deviceInterfacePath', 'locator']);
const SERIAL_FIELDS = Object.freeze(['serial', 'serialNumber']);
const SERIAL_SOURCE_USB_DESCRIPTOR = 'usb-device-descriptor';
const CMSIS_CANDIDATE_ALLOWED_FIELDS = Object.freeze([
  ...PATH_FIELDS,
  ...SERIAL_FIELDS,
  'serialSource',
  'serialStable',
  'speed',
  'maxPacketSize',
  'vid',
  'vendorId',
  'pid',
  'productId',
  'mi',
  'interfaceNumber',
]);

function probeBindingError(code, reason, message, details = {}) {
  return {
    code,
    reason,
    message,
    details: { ...details, reason },
  };
}

function bindingArgumentError(reason, message, details = {}) {
  const error = new TypeError(message);
  error.code = 'probe/invalid';
  error.reason = reason;
  error.details = { ...details, reason };
  return error;
}

/**
 * 严格解析 Windows WinUSB 设备接口路径（按传入 CMSIS profile 的接口号/GUID 白名单）。
 */
export function parseWinUsbDevicePath(value, { profile = CMSIS_DAP_V2_PROBE_PROFILE } = {}) {
  assertCmsisDapV2Profile(profile);
  return parseWinUsbInterfacePath(value, {
    interfaceGuids: profile.interfaceGuids,
    interfaceNumbers: profile.interfaceNumbers,
  });
}

function normalizeCandidateInterfaceNumber(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    return value.toString(16).toUpperCase().padStart(2, '0');
  }
  if (typeof value !== 'string' || !/^[0-9A-Fa-f]{2}$/.test(value)) return null;
  return value.toUpperCase();
}

function collectPathEvidence(raw, profile) {
  const pathInfos = new Map();
  const errors = [];
  const provided = [];
  for (const field of PATH_FIELDS) {
    if (!present(raw, field)) continue;
    const value = raw[field];
    provided.push({ field, value });
    if (typeof value !== 'string') {
      errors.push(probeBindingError('probe/invalid-path', 'winusb-path-invalid',
        `WinUSB candidate ${field} must be a string`, { field }));
      continue;
    }
    const parsed = parseWinUsbDevicePath(value, { profile });
    if (parsed.ok) {
      pathInfos.set(parsed.value.pathKey, parsed.value);
    } else {
      errors.push({
        ...parsed.error,
        details: { ...parsed.error.details, field },
      });
    }
  }
  if (provided.length === 0) {
    return {
      pathInfos,
      error: probeBindingError('probe/invalid-path', 'winusb-path-missing', 'WinUSB candidate requires a device interface path'),
    };
  }
  if (errors.length > 0) {
    return { pathInfos, error: errors[0] };
  }
  const distinct = new Set(provided.map((entry) => entry.value));
  if (distinct.size > 1) {
    return {
      pathInfos,
      error: probeBindingError('probe/invalid-path', 'winusb-path-conflict',
        'WinUSB candidate provides conflicting path fields', { fields: provided.map((entry) => entry.field) }),
    };
  }
  if (pathInfos.size === 0) {
    return {
      pathInfos,
      error: probeBindingError('probe/invalid-path', 'winusb-path-invalid', 'WinUSB device path is malformed'),
    };
  }
  return { pathInfos, error: null };
}

function collectSerialEvidence(raw, profile) {
  const values = [];
  for (const field of SERIAL_FIELDS) {
    if (!present(raw, field)) continue;
    values.push({ field, value: raw[field] });
  }
  const serialKeys = new Set();
  if (values.length === 0) {
    return {
      serialKeys,
      error: probeBindingError('probe/identity-incomplete', 'serial-missing', 'CMSIS-DAP v2 candidate requires an explicit serial number'),
    };
  }
  const normalizedValues = [];
  let error = null;
  for (const { field, value } of values) {
    if (value === null || value === undefined) {
      error ??= probeBindingError('probe/identity-incomplete', 'serial-missing', 'CMSIS-DAP v2 candidate serial number is empty', { field });
      continue;
    }
    if (typeof value !== 'string') {
      error ??= probeBindingError('probe/identity-incomplete', 'serial-invalid', 'CMSIS-DAP v2 candidate serial number must be a string', { field });
      continue;
    }
    const trimmed = value.trim();
    if (trimmed === '') {
      error ??= probeBindingError('probe/identity-incomplete', 'serial-missing', 'CMSIS-DAP v2 candidate serial number is empty', { field });
      continue;
    }
    const normalized = trimmed.toUpperCase();
    serialKeys.add(normalized);
    normalizedValues.push({ field, normalized });
    if (value !== trimmed || !profile.serialPattern.test(value)) {
      error ??= probeBindingError('probe/identity-incomplete', 'serial-invalid', 'CMSIS-DAP v2 candidate serial number is invalid', { field });
    }
  }
  if (new Set(normalizedValues.map((entry) => entry.normalized)).size > 1) {
    error = probeBindingError('probe/identity-mismatch', 'serial-mismatch', 'candidate provides conflicting serial fields', {
      serials: normalizedValues.map((entry) => entry.normalized),
    });
  }
  return { serialKeys, error };
}

function collectSerialEvidenceMeta(raw, profile) {
  const sourcePresent = present(raw, 'serialSource');
  const sourceValue = sourcePresent ? raw.serialSource : null;
  let error = null;
  if (sourceValue === null || sourceValue === undefined || sourceValue === '') {
    error = probeBindingError('probe/identity-source-invalid', 'serial-source-missing',
      'CMSIS-DAP v2 candidate requires serialSource=usb-device-descriptor from provider');
  } else if (typeof sourceValue !== 'string' || !profile.serialSources.includes(sourceValue)) {
    error = probeBindingError('probe/identity-source-invalid', 'serial-source-invalid',
      'CMSIS-DAP v2 candidate serialSource must be usb-device-descriptor', { serialSource: sourceValue });
  }
  if (error === null && raw.serialStable !== true) {
    error = probeBindingError('probe/identity-source-invalid', 'serial-unstable',
      'CMSIS-DAP v2 provider must attest serialStable=true for re-enumeration identity');
  }
  return { serialSource: sourceValue, error };
}

function validateCandidateIdentityFields(raw, pathInfos) {
  const checks = [
    { fields: ['vid', 'vendorId'], label: 'vid', extract: (value) => (typeof value === 'string' ? upperOfText(value) : null), pick: (info) => info.vendorId },
    { fields: ['pid', 'productId'], label: 'pid', extract: (value) => (typeof value === 'string' ? upperOfText(value) : null), pick: (info) => info.productId },
    { fields: ['mi', 'interfaceNumber'], label: 'mi', extract: (value) => normalizeCandidateInterfaceNumber(value), pick: (info) => info.interfaceNumber },
  ];
  for (const check of checks) {
    for (const field of check.fields) {
      if (!present(raw, field)) continue;
      const normalized = check.extract(raw[field]);
      for (const pathInfo of pathInfos.values()) {
        if (normalized === null || normalized !== check.pick(pathInfo)) {
          return probeBindingError('probe/identity-mismatch', 'winusb-identity-mismatch',
            `candidate ${field} does not match WinUSB device path ${check.label}`,
            { field, provided: normalized, path: pathInfo.raw });
        }
      }
    }
  }
  return null;
}

function validateUsbFacts(raw, profile) {
  const hasSpeed = present(raw, 'speed');
  const hasMps = present(raw, 'maxPacketSize');
  if (!hasSpeed || !hasMps) {
    return probeBindingError('probe/hardware-facts-mismatch', 'usb-facts-missing',
      'CMSIS-DAP v2 provider must report USB speed and maxPacketSize evidence',
      { required: profile.requiredUsbFacts });
  }
  const speed = raw.speed;
  const maxPacketSize = raw.maxPacketSize;
  if (typeof speed !== 'number' || speed !== profile.requiredUsbFacts.speed) {
    return probeBindingError('probe/hardware-facts-mismatch', 'usb-speed-mismatch',
      `CMSIS-DAP v2 requires USB speed=${profile.requiredUsbFacts.speed}`, { provided: speed, required: profile.requiredUsbFacts.speed });
  }
  if (typeof maxPacketSize !== 'number' || maxPacketSize !== profile.requiredUsbFacts.maxPacketSize) {
    return probeBindingError('probe/hardware-facts-mismatch', 'usb-mps-mismatch',
      `CMSIS-DAP v2 requires maxPacketSize=${profile.requiredUsbFacts.maxPacketSize}`,
      { provided: maxPacketSize, required: profile.requiredUsbFacts.maxPacketSize });
  }
  return null;
}

function analyzeCandidate(raw, profile) {
  const entry = {
    raw,
    pathInfos: new Map(),
    pathKeys: new Set(),
    serialKeys: new Set(),
    serialSource: null,
    primaryError: null,
    filtered: false,
    identity: null,
  };
  if (!isPlainObject(raw)) {
    entry.primaryError = probeBindingError('probe/invalid', 'invalid-descriptor', 'probe candidate must be an object');
    return entry;
  }
  const injectedFields = injectedCapabilityFieldsOf(raw);
  const unknownFields = Object.keys(raw)
    .filter((key) => raw[key] !== undefined && !CMSIS_CANDIDATE_ALLOWED_FIELDS.includes(key));
  const pathOutcome = collectPathEvidence(raw, profile);
  for (const [key, info] of pathOutcome.pathInfos) {
    entry.pathInfos.set(key, info);
    entry.pathKeys.add(key);
  }
  const identityFieldError = validateCandidateIdentityFields(raw, entry.pathInfos);
  const serialOutcome = collectSerialEvidence(raw, profile);
  entry.serialKeys = serialOutcome.serialKeys;
  const serialMeta = collectSerialEvidenceMeta(raw, profile);
  entry.serialSource = serialMeta.serialSource;
  const usbFactsError = validateUsbFacts(raw, profile);

  if (injectedFields.length > 0) {
    entry.primaryError = probeBindingError('probe/capability-injected', 'injected-probe-capability',
      `probe candidate must not inject capability field ${injectedFields[0]}`, { field: injectedFields[0], fields: injectedFields });
  } else if (unknownFields.length > 0) {
    entry.primaryError = probeBindingError('probe/invalid', 'invalid-candidate-field',
      `probe candidate contains unsupported field ${unknownFields[0]}`, { field: unknownFields[0], fields: unknownFields });
  } else if (pathOutcome.error !== null) {
    entry.primaryError = pathOutcome.error;
  } else if (identityFieldError !== null) {
    entry.primaryError = identityFieldError;
  } else if (serialMeta.error !== null) {
    entry.primaryError = serialMeta.error;
  } else if (serialOutcome.error !== null) {
    entry.primaryError = serialOutcome.error;
  } else if (entry.serialKeys.size === 1
    && [...entry.pathInfos.values()].some((info) => info.instanceId.toUpperCase().includes([...entry.serialKeys][0]))) {
    entry.primaryError = probeBindingError('probe/identity-source-invalid', 'serial-instance-fragment',
      'CMSIS-DAP v2 serial number must not be derived from or equal the WinUSB path instance fragment');
  } else if (usbFactsError !== null) {
    entry.primaryError = usbFactsError;
  }

  if (entry.pathInfos.size > 0) {
    entry.filtered = ![...entry.pathInfos.values()]
      .some((info) => probeProfileAllowsVidPid(profile, info.vendorId, info.productId));
  }

  if (entry.primaryError === null && !entry.filtered && entry.pathInfos.size === 1 && entry.serialKeys.size === 1) {
    const pathInfo = [...entry.pathInfos.values()][0];
    const serial = [...entry.serialKeys][0];
    entry.identity = Object.freeze({
      vid: pathInfo.vendorId,
      pid: pathInfo.productId,
      serial,
      physicalId: physicalIdOf({ vid: pathInfo.vendorId, pid: pathInfo.productId, serial, profile }),
      probeRef: cmsisDapV2ProbeRefOf({ vid: pathInfo.vendorId, pid: pathInfo.productId, serial }),
      pathInfo,
    });
  }
  return entry;
}

function safeAnalyzeCandidate(raw, profile) {
  try {
    return analyzeCandidate(raw, profile);
  } catch (error) {
    const message = typeof error?.message === 'string' && error.message !== '' ? error.message : 'candidate read failed';
    return {
      raw,
      pathInfos: new Map(),
      pathKeys: new Set(),
      serialKeys: new Set(),
      serialSource: null,
      primaryError: probeBindingError('probe/invalid', 'candidate-read-failed', `probe candidate could not be read: ${message.slice(0, 200)}`),
      filtered: false,
      identity: null,
    };
  }
}

function conflictErrorFor(entry, { pathOwners, serialOwners }) {
  const conflictingPaths = [...entry.pathKeys]
    .filter((key) => (pathOwners.get(key)?.size ?? 0) > 1);
  if (conflictingPaths.length > 0) {
    const first = entry.pathInfos.get(conflictingPaths[0]);
    return probeBindingError('probe/ambiguous', 'duplicate-winbus-path',
      '多个候选指向同一 WinUSB 设备路径，拒绝猜测目标',
      { path: first?.raw ?? null, pathKeys: conflictingPaths });
  }
  const conflictingSerials = [...entry.serialKeys]
    .filter((serial) => (serialOwners.get(serial)?.size ?? 0) > 1);
  if (conflictingSerials.length === 0) return null;
  const involved = new Set();
  for (const serial of conflictingSerials) {
    for (const owner of serialOwners.get(serial) ?? []) involved.add(owner);
  }
  const pathInfos = [...involved].flatMap((owner) => [...owner.pathInfos.values()]);
  const vidPidKeys = new Set(pathInfos.map((info) => `${info.vendorId}:${info.productId}`));
  const pathKeys = new Set(pathInfos.map((info) => info.pathKey));
  const interfaces = new Set(pathInfos.map((info) => info.interfaceNumber));
  const anyMissingPath = [...involved].some((owner) => owner.pathKeys.size === 0);
  let reason = 'duplicate-physical-identity';
  let message = '物理探针身份重复，拒绝绑定';
  if (vidPidKeys.size > 1 || anyMissingPath) {
    reason = 'duplicate-serial-identity';
    message = '同一序列号在不同 VID/PID 或路径下重复出现，VID/PID 白名单不能降低唯一性，拒绝绑定';
  } else if (pathKeys.size > 1 || interfaces.size > 1) {
    reason = 'multiple-interfaces-for-serial';
    message = '同一序列号匹配到多个 WinUSB 路径/接口，存在多接口歧义，拒绝绑定';
  }
  const firstPath = pathInfos[0]?.raw ?? null;
  return probeBindingError('probe/ambiguous', reason, message, {
    path: firstPath,
    serial: conflictingSerials[0],
    serials: conflictingSerials,
  });
}

function publicError(error, entry) {
  const pathInfo = entry.pathInfos.size > 0 ? [...entry.pathInfos.values()][0] : null;
  const path = error.details?.path ?? pathInfo?.raw ?? null;
  const probeRef = entry.identity?.probeRef ?? null;
  return Object.freeze({
    code: error.code,
    reason: error.reason,
    message: error.message,
    path,
    probeRef,
    details: error.details,
  });
}

/**
 * 纯同步绑定：对完整候选集做路径/序列号/接口冲突统计，只返回唯一可证明的探针。
 * 任何冲突或非法候选只进入 errors，绝不以遍历顺序选首个；VID/PID 不在白名单但可识别
 * 身份的候选仍参与路径/序列号冲突统计（白名单不降低唯一性），仅无冲突时才被静默过滤。
 */
export function bindCmsisDapV2Candidates(candidates, options = {}) {
  if (!isPlainObject(options)) throw bindingArgumentError('invalid-options', 'bind options must be a plain object');
  const { profile = CMSIS_DAP_V2_PROBE_PROFILE } = options;
  if (!Array.isArray(candidates)) throw bindingArgumentError('candidates-not-array', 'candidates must be an array');
  assertCmsisDapV2Profile(profile);
  const registry = createProbeRegistry([], { profile });
  for (let index = 0; index < candidates.length; index += 1) {
    if (!(index in candidates)) {
      throw bindingArgumentError('candidates-sparse', 'candidates must be a dense array without holes', { index });
    }
  }
  const entries = candidates.map((raw) => safeAnalyzeCandidate(raw, profile));

  const pathOwners = new Map();
  for (const entry of entries) {
    for (const pathKey of entry.pathKeys) {
      const owners = pathOwners.get(pathKey);
      if (owners === undefined) pathOwners.set(pathKey, new Set([entry]));
      else owners.add(entry);
    }
  }
  const serialOwners = new Map();
  for (const entry of entries) {
    for (const serial of entry.serialKeys) {
      const owners = serialOwners.get(serial);
      if (owners === undefined) serialOwners.set(serial, new Set([entry]));
      else owners.add(entry);
    }
  }

  const probes = [];
  const errors = [];
  let filtered = 0;
  for (const entry of entries) {
    const conflict = conflictErrorFor(entry, { pathOwners, serialOwners });
    if (entry.primaryError !== null) {
      errors.push(publicError(entry.primaryError, entry));
      continue;
    }
    if (conflict !== null) {
      errors.push(publicError(conflict, entry));
      continue;
    }
    if (entry.filtered) {
      filtered += 1;
      continue;
    }
    if (entry.identity === null) {
      errors.push(publicError(probeBindingError('probe/invalid', 'invalid-descriptor', 'probe candidate identity is incomplete'), entry));
      continue;
    }
    const { pathInfo, vid, pid, serial, probeRef } = entry.identity;
    let descriptor;
    try {
      descriptor = registry.register({
        probeRef,
        transport: profile.transport,
        protocol: profile.protocol,
        vid,
        pid,
        serial,
        locator: pathInfo.raw,
        interfaceNumber: pathInfo.interfaceNumber,
      });
    } catch (error) {
      errors.push(publicError(probeBindingError(
        typeof error?.code === 'string' ? error.code : 'probe/invalid',
        typeof error?.reason === 'string' ? error.reason : 'probe-binding-failed',
        error?.message ?? 'probe binding failed',
        error?.details ?? {},
      ), entry));
      continue;
    }
    probes.push(Object.freeze({
      ...descriptor,
      devicePath: pathInfo.raw,
      identitySource: entry.serialSource,
    }));
  }

  const compareText = (left, right) => (left < right ? -1 : (left > right ? 1 : 0));
  probes.sort((left, right) => compareText(left.probeRef, right.probeRef));
  errors.sort((left, right) => {
    const leftKey = `${left.path ?? ''}\0${left.reason}\0${left.probeRef ?? ''}`;
    const rightKey = `${right.path ?? ''}\0${right.reason}\0${right.probeRef ?? ''}`;
    return compareText(leftKey, rightKey);
  });
  return {
    ok: true,
    probes,
    errors,
    unrecognized: candidates.length - probes.length,
    filtered,
  };
}

function enumerationFailure(code, reason, message, details = {}) {
  const error = Object.freeze({
    code,
    reason,
    message,
    path: null,
    probeRef: null,
    details: Object.freeze({ ...details, reason }),
  });
  return {
    ok: false,
    failed: true,
    probes: [],
    errors: [error],
    unrecognized: 0,
    filtered: 0,
  };
}

function resolveDeviceProvider({ listDevices, provider }) {
  const hasList = listDevices !== null && listDevices !== undefined;
  const hasProvider = provider !== null && provider !== undefined;
  if (hasList && hasProvider) {
    return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-conflict',
      'listDevices 与 provider 不得同时提供') };
  }
  if (!hasList && !hasProvider) {
    return { error: enumerationFailure('probe/enumeration-unavailable', 'winusb-enumeration-provider-missing',
      'CMSIS-DAP v2 枚举需要注入设备 provider；本模块不调用真实 USB/WinUSB 枚举入口') };
  }
  if (hasList) {
    if (typeof listDevices !== 'function') {
      return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-invalid',
        'listDevices 必须是函数') };
    }
    return { invoke: () => listDevices() };
  }
  if (typeof provider === 'function') return { invoke: () => provider() };
  if (isPlainObject(provider)) {
    let candidate;
    try {
      candidate = provider.listDevices;
    } catch {
      candidate = null;
    }
    if (typeof candidate === 'function') return { invoke: () => provider.listDevices() };
  }
  return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-invalid',
    'provider 必须是函数或包含 listDevices 函数的对象') };
}

/**
 * 异步枚举入口：只调用调用方注入的 `listDevices` 或 `provider`（函数或 { listDevices }）。
 * 未注入时直接返回 provider-missing 结构化失败，绝不回退到真实 USB/WinUSB 枚举或子进程；
 * provider 异常/非法返回/候选读取异常均转为结构化失败，不向调用方 reject。
 */
export async function enumerateCmsisDapV2Probes(options = {}) {
  if (!isPlainObject(options)) {
    return enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-options-invalid',
      'enumerate options must be a plain object');
  }
  const {
    listDevices = null,
    provider = null,
    profile = CMSIS_DAP_V2_PROBE_PROFILE,
  } = options;
  const resolved = resolveDeviceProvider({ listDevices, provider });
  if (resolved.error !== undefined) return resolved.error;
  let rawDevices;
  try {
    rawDevices = await resolved.invoke();
  } catch (error) {
    const message = typeof error?.message === 'string' && error.message !== ''
      ? error.message.slice(0, 200)
      : 'unknown error';
    return enumerationFailure(
      'probe/enumeration-failed',
      'winusb-enumeration-failed',
      `CMSIS-DAP v2 设备 provider 失败：${message}`,
    );
  }
  if (!Array.isArray(rawDevices)) {
    return enumerationFailure(
      'probe/enumeration-invalid',
      'winusb-enumeration-invalid-response',
      'CMSIS-DAP v2 设备 provider 必须返回候选数组',
    );
  }
  try {
    return bindCmsisDapV2Candidates(rawDevices, { profile });
  } catch (error) {
    return enumerationFailure(
      typeof error?.code === 'string' ? error.code : 'probe/enumeration-invalid',
      typeof error?.reason === 'string' ? error.reason : 'winusb-enumeration-binding-failed',
      typeof error?.message === 'string' && error.message !== '' ? error.message : 'bind failed',
    );
  }
}

export { CMSIS_DAP_V2_PROBE_PROFILE, cmsisDapV2ProbeRefOf };
