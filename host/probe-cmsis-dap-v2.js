/**
 * 通用 CMSIS-DAP v2 (WinUSB) 探针枚举与严格物理唯一绑定（L1，纯数据/校验）。
 *
 * 约束与责任划分：
 * - 枚举 provider 必须由 `createCmsisDapV2Provider({ readDevices })` 构造：适配器为每个
 *   候选生成模块私有 WeakMap 封存的字段快照与不可伪造 token，绑定层只接受该 token；
 *   裸普通对象即使自带 serialSource/serialStable/speed/maxPacketSize 也只能作为
 *   `provider-evidence-untrusted` 被拒绝，不能产生可绑定证据。
 * - 受信 provider 的前置条件（必须由真实 WinUSB/USB 描述符证据满足，本层核验快照字段）：
 *   * `serialSource: 'usb-device-descriptor'` 且 `serialStable: true`：序列号必须从真实
 *     USB 设备描述符读取且跨重新枚举稳定，禁止使用路径实例片段或动态序列号；
 *   * `speed` / `maxPacketSize` 必须匹配 profile.requiredUsbFacts（标准 1209:0001 为
 *     High Speed speed=3、MPS=512），缺失或不匹配 fail closed；
 *   * 设备已验证能力只接受受信 provider 的 DAP_Info（dapInfo）或实测（verifiedCapabilities）
 *     证据，且不得超出 profile.protocolCapabilities 允许范围；未提供证据时描述符显式
 *     unknown/unverified，由兼容性判定 fail-closed；capabilities/caps/features 等自报字段一律拒绝。
 * - 本模块不 import serialport、不启动子进程、不调用任何原生 USB/WinUSB 枚举入口、不创建适配器。
 *   未注入受信 provider 时 fail closed，绝不猜测或偷跑真实枚举。
 * - 路径/序列号证据按字段独立安全读取（含 getter 抛错快照）；读取异常只补对应字段错误，
 *   不丢弃已提取证据。完整候选集冲突统计与最终接受/过滤分离：非法、读取异常、能力注入、
 *   身份不一致、序列号别名/格式、非白名单候选暴露的路径键与序列号键全部参与冲突统计。
 */

import {
  CMSIS_DAP_V2_PROBE_PROFILE,
  INJECTED_PROBE_CAPABILITY_FIELDS,
  PROBE_CAPABILITY_SOURCES,
  PROBE_CAPABILITY_UNKNOWN,
  PROBE_CAPABILITY_UNVERIFIED,
  PROBE_CAPABILITY_VERIFIED,
  assertCmsisDapV2Profile,
  cmsisDapV2ProbeRefOf,
  createProbeRegistry,
  physicalIdOf,
  probeProfileAllowsVidPid,
} from './probe-registry.js';
import { parseWinUsbInterfacePath } from './winusb-device-path.js';

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
};
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const present = (object, key) => hasOwn(object, key) && object[key] !== undefined;
const upperOfText = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim().toUpperCase() : null);

const PATH_FIELDS = Object.freeze(['path', 'devicePath', 'deviceInterfacePath', 'locator']);
const SERIAL_FIELDS = Object.freeze(['serial', 'serialNumber']);
const SERIAL_SOURCE_USB_DESCRIPTOR = 'usb-device-descriptor';
const CMSIS_DAP_V2_READER_SPEED_ERRORS = Object.freeze([
  'device-speed-query-failed',
  'device-speed-length-invalid',
  'device-speed-value-invalid',
  'device-speed-buffer-invalid',
]);
const CMSIS_DAP_V2_READER_ERRORS = Object.freeze([
  'open-failed',
  'winusb-init-failed',
  'query-failed',
  ...CMSIS_DAP_V2_READER_SPEED_ERRORS,
]);
const CMSIS_DAP_V2_READER_ERROR_SET = new Set(CMSIS_DAP_V2_READER_ERRORS);
const CMSIS_DAP_V2_READER_SPEED_ERROR_SET = new Set(CMSIS_DAP_V2_READER_SPEED_ERRORS);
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
  'dapInfo',
  'verifiedCapabilities',
  'capabilitySource',
  'capabilityVerification',
  'error',
  'diagnostics',
]);

/**
 * 仅接受受限的 reader 诊断字段（speedOk/speedLen/speedValue），其余字段忽略；
 * 类型或值域非法时返回 null，避免任意对象/高字节污染进入 provider 错误详情。
 */
function normalizeCmsisDapV2ReaderDiagnostics(value) {
  if (!isPlainObject(value)) return null;
  const diagnostics = {};
  for (const key of ['speedOk', 'speedLen', 'speedValue']) {
    if (!hasOwn(value, key)) continue;
    let raw;
    try {
      raw = value[key];
    } catch {
      return null;
    }
    if (key === 'speedOk') {
      if (typeof raw !== 'boolean') return null;
      diagnostics.speedOk = raw;
    } else if (key === 'speedLen') {
      if (!Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) return null;
      diagnostics.speedLen = raw;
    } else if (raw === null) {
      diagnostics.speedValue = null;
    } else {
      if (!Number.isInteger(raw) || raw < 0 || raw > 0xff) return null;
      diagnostics.speedValue = raw;
    }
  }
  return Object.keys(diagnostics).length > 0 ? diagnostics : null;
}

/** 模块私有证据封存：token -> 字段安全快照；只有本模块 provider 能创建可绑定 token。 */
const SEALED_CANDIDATES = new WeakMap();
/** 受信 provider 对象/其 listDevices 函数；裸函数或裸对象不在集合内。 */
const TRUSTED_PROVIDERS = new WeakSet();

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

function providerConfigError(reason, message, details = {}) {
  const error = new TypeError(message);
  error.code = 'probe/invalid-provider-config';
  error.reason = reason;
  error.details = { ...details, reason };
  return error;
}

function readPlainOptionsSnapshot(object, label, errorFactory) {
  if (!isPlainObject(object)) {
    throw errorFactory('invalid-options', `${label} must be a plain object`);
  }
  let keys;
  try {
    keys = Object.keys(object);
  } catch {
    throw errorFactory('options-read-failed', `${label} could not be read`);
  }
  const snapshot = Object.create(null);
  for (const key of keys) {
    let value;
    try {
      value = object[key];
    } catch {
      throw errorFactory('options-read-failed', `${label} field ${key} could not be read`, { field: key });
    }
    snapshot[key] = value;
  }
  return snapshot;
}

/**
 * 严格解析 Windows WinUSB 设备接口路径（按传入 CMSIS profile 的接口号/GUID 白名单）。
 * options 非法或 profile 错配时返回/抛出带 code/reason 的结构化错误。
 */
export function parseWinUsbDevicePath(value, options = {}) {
  if (!isPlainObject(options)) {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path-config', 'winusb-parser-config-invalid',
        'WinUSB device path parser options must be a plain object'),
    };
  }
  let profile;
  try {
    profile = hasOwn(options, 'profile') && options.profile !== undefined
      ? options.profile
      : CMSIS_DAP_V2_PROBE_PROFILE;
  } catch {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path-config', 'winusb-parser-config-invalid',
        'WinUSB device path parser options could not be read'),
    };
  }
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

/**
 * 字段级安全快照：只做一次读取，getter 抛错只记录该字段读取失败，不影响其他字段。
 * 快照只保存在模块私有 WeakMap 中，不向调用方暴露。
 */
function buildRawSnapshot(raw) {
  const snapshot = { object: false, keys: Object.freeze([]), reads: new Map(), keysError: false };
  if (!isPlainObject(raw)) return snapshot;
  snapshot.object = true;
  let keys;
  try {
    keys = Object.keys(raw);
  } catch {
    snapshot.keysError = true;
    return snapshot;
  }
  snapshot.keys = Object.freeze(keys);
  for (const key of keys) {
    try {
      snapshot.reads.set(key, { ok: true, value: raw[key] });
    } catch {
      snapshot.reads.set(key, { ok: false });
    }
  }
  return snapshot;
}

function sealCandidate(raw) {
  const token = Object.freeze({});
  SEALED_CANDIDATES.set(token, buildRawSnapshot(raw));
  return token;
}

function sealDeviceList(rawDevices) {
  if (!Array.isArray(rawDevices)) return rawDevices;
  const sealed = new Array(rawDevices.length);
  for (let index = 0; index < rawDevices.length; index += 1) {
    if (index in rawDevices) sealed[index] = sealCandidate(rawDevices[index]);
  }
  return sealed;
}

/**
 * 受信 WinUSB provider 适配器工厂：readDevices 返回原始 USB 描述符观测数组（或 Promise），
 * 适配器将其逐候选封存为模块私有证据 token 后返回；绑定层只接受封存 token。
 * 真实实现须由受信适配器读取 Windows WinUSB/USB 描述符并填充 serial/serialSource/
 * serialStable/speed/maxPacketSize 等证据字段；本层不提供真实设备访问实现。
 */
export function createCmsisDapV2Provider(options) {
  if (options === undefined) options = {};
  const snapshot = readPlainOptionsSnapshot(options, 'CMSIS-DAP v2 provider options', providerConfigError);
  const unknown = Object.keys(snapshot).filter((key) => key !== 'readDevices' && snapshot[key] !== undefined);
  if (unknown.length > 0) {
    throw providerConfigError('unknown-option', 'CMSIS-DAP v2 provider options contain unknown fields', { unknown });
  }
  if (typeof snapshot.readDevices !== 'function') {
    throw providerConfigError('invalid-read-devices', 'CMSIS-DAP v2 provider requires a readDevices function');
  }
  const readDevices = snapshot.readDevices;
  const listDevices = function listDevices(...args) {
    const result = readDevices(...args);
    let thenable = false;
    try {
      thenable = result !== null && typeof result === 'object' && typeof result.then === 'function';
    } catch {
      thenable = false;
    }
    if (thenable) return Promise.resolve(result).then(sealDeviceList);
    return sealDeviceList(result);
  };
  const provider = Object.freeze({ listDevices });
  TRUSTED_PROVIDERS.add(provider);
  TRUSTED_PROVIDERS.add(listDevices);
  return provider;
}

function createSource(snapshot) {
  const keySet = new Set(snapshot.keys);
  return {
    object: snapshot.object,
    keysError: snapshot.keysError,
    keys: snapshot.keys,
    has: (key) => keySet.has(key),
    read: (key) => snapshot.reads.get(key) ?? { ok: true, value: undefined },
  };
}

function collectPathEvidence(readField, profile) {
  const pathInfos = new Map();
  const errors = [];
  const provided = [];
  let readFailedField = null;
  for (const field of PATH_FIELDS) {
    const fieldRead = readField(field);
    if (!fieldRead.ok) {
      readFailedField ??= field;
      provided.push({ field, unreadable: true });
      continue;
    }
    if (!fieldRead.present) continue;
    provided.push({ field, value: fieldRead.value });
    if (typeof fieldRead.value !== 'string') {
      errors.push(probeBindingError('probe/invalid-path', 'winusb-path-invalid',
        `WinUSB candidate ${field} must be a string`, { field }));
      continue;
    }
    const parsed = parseWinUsbDevicePath(fieldRead.value, { profile });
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
  if (errors.length > 0) return { pathInfos, error: errors[0] };
  if (readFailedField !== null) {
    return {
      pathInfos,
      error: probeBindingError('probe/invalid', 'candidate-read-failed',
        `probe candidate field ${readFailedField} could not be read`, { field: readFailedField }),
    };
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

function collectSerialEvidence(readField, profile) {
  const values = [];
  let readFailedField = null;
  for (const field of SERIAL_FIELDS) {
    const fieldRead = readField(field);
    if (!fieldRead.ok) {
      readFailedField ??= field;
      continue;
    }
    if (!fieldRead.present) continue;
    values.push({ field, value: fieldRead.value });
  }
  const serialKeys = new Set();
  if (values.length === 0 && readFailedField === null) {
    return {
      serialKeys,
      error: probeBindingError('probe/identity-incomplete', 'serial-missing', 'CMSIS-DAP v2 candidate requires an explicit serial number'),
    };
  }
  const normalizedValues = [];
  let error = readFailedField === null
    ? null
    : probeBindingError('probe/invalid', 'candidate-read-failed',
      `probe candidate field ${readFailedField} could not be read`, { field: readFailedField });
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

function collectSerialEvidenceMeta(readField, profile) {
  const sourceField = readField('serialSource');
  const stableField = readField('serialStable');
  let error = null;
  if (!sourceField.ok || !stableField.ok) {
    const field = !sourceField.ok ? 'serialSource' : 'serialStable';
    error = probeBindingError('probe/invalid', 'candidate-read-failed',
      `probe candidate field ${field} could not be read`, { field });
  } else {
    const sourceValue = sourceField.present ? sourceField.value : null;
    if (sourceValue === null || sourceValue === undefined || sourceValue === '') {
      error = probeBindingError('probe/identity-source-invalid', 'serial-source-missing',
        'CMSIS-DAP v2 candidate requires serialSource=usb-device-descriptor from provider');
    } else if (typeof sourceValue !== 'string' || !profile.serialSources.includes(sourceValue)) {
      error = probeBindingError('probe/identity-source-invalid', 'serial-source-invalid',
        'CMSIS-DAP v2 candidate serialSource must be usb-device-descriptor', { serialSource: sourceValue });
    }
    if (error === null && (!stableField.present || stableField.value !== true)) {
      error = probeBindingError('probe/identity-source-invalid', 'serial-unstable',
        'CMSIS-DAP v2 provider must attest serialStable=true for re-enumeration identity');
    }
  }
  return { serialSource: sourceField.ok && sourceField.present ? sourceField.value : null, error };
}

function collectReaderFailure(readField) {
  const errorField = readField('error');
  if (!errorField.ok || !errorField.present) return { error: null };
  const readerError = errorField.value;
  if (typeof readerError !== 'string' || !CMSIS_DAP_V2_READER_ERROR_SET.has(readerError)) {
    return {
      error: probeBindingError('probe/invalid', 'invalid-reader-error',
        'CMSIS-DAP v2 candidate reader error is invalid', { field: 'error' }),
    };
  }
  const diagnosticsField = readField('diagnostics');
  if (!diagnosticsField.ok) return { error: null };
  const diagnostics = diagnosticsField.present
    ? normalizeCmsisDapV2ReaderDiagnostics(diagnosticsField.value)
    : null;
  if (diagnosticsField.present && diagnostics === null) {
    return {
      error: probeBindingError('probe/invalid', 'invalid-reader-diagnostics',
        'CMSIS-DAP v2 candidate reader diagnostics are invalid',
        { field: 'diagnostics', readerError }),
    };
  }
  const details = {
    error: readerError,
    readerError,
    ...(diagnostics === null ? {} : { diagnostics, ...diagnostics }),
  };
  if (CMSIS_DAP_V2_READER_SPEED_ERROR_SET.has(readerError)) {
    return {
      error: probeBindingError('probe/hardware-facts-mismatch', readerError,
        `CMSIS-DAP v2 DEVICE_SPEED validation failed: ${readerError}`, details),
    };
  }
  return {
    error: probeBindingError('probe/reader-failed', readerError,
      `CMSIS-DAP v2 WinUSB reader failed: ${readerError}`, details),
  };
}

function validateCandidateIdentityFields(readField, pathInfos) {
  const checks = [
    { fields: ['vid', 'vendorId'], label: 'vid', extract: (value) => (typeof value === 'string' ? upperOfText(value) : null), pick: (info) => info.vendorId },
    { fields: ['pid', 'productId'], label: 'pid', extract: (value) => (typeof value === 'string' ? upperOfText(value) : null), pick: (info) => info.productId },
    { fields: ['mi', 'interfaceNumber'], label: 'mi', extract: (value) => normalizeCandidateInterfaceNumber(value), pick: (info) => info.interfaceNumber },
  ];
  for (const check of checks) {
    for (const field of check.fields) {
      const fieldRead = readField(field);
      if (!fieldRead.ok || !fieldRead.present) continue;
      const normalized = check.extract(fieldRead.value);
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

function validateUsbFacts(readField, profile) {
  const speedField = readField('speed');
  const mpsField = readField('maxPacketSize');
  if (!speedField.ok || !mpsField.ok) return null;
  if (!speedField.present || !mpsField.present) {
    return probeBindingError('probe/hardware-facts-mismatch', 'usb-facts-missing',
      'CMSIS-DAP v2 provider must report USB speed and maxPacketSize evidence',
      { required: profile.requiredUsbFacts });
  }
  const speed = speedField.value;
  const maxPacketSize = mpsField.value;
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

function allowedCapabilityMapOf(profile) {
  const source = isPlainObject(profile?.protocolCapabilities)
    ? profile.protocolCapabilities
    : profile?.capabilities;
  const result = {};
  if (isPlainObject(source)) {
    for (const key of Object.keys(source)) {
      if (source[key] === true) result[key] = true;
    }
  }
  return result;
}

const DAP_INFO_ALLOWED_FIELDS = Object.freeze([
  'caps', 'capabilities', 'swd', 'jtag',
  'protocol', 'protocolVersion', 'version', 'firmwareVersion',
  'vendor', 'product', 'serial', 'serialNumber',
  'targetVendor', 'targetName', 'deviceVendor', 'deviceName',
]);
const DAP_INFO_TEXT_FIELDS = Object.freeze([
  'protocol', 'protocolVersion', 'version', 'firmwareVersion',
  'vendor', 'product', 'serial', 'serialNumber', 'targetVendor', 'targetName', 'deviceVendor', 'deviceName',
]);
const DAP_INFO_CAPABILITY_BITS = Object.freeze({ swd: 0x01, jtag: 0x02 });

function capabilityConflict(message, details = {}) {
  return probeBindingError('probe/capability-conflict', 'probe-capability-conflict', message, details);
}

function capabilityEvidenceInvalid(reason, message, details = {}) {
  return probeBindingError('probe/capability-evidence-invalid', reason, message, details);
}

function parseDapCapabilityObject(value, allowedMap, field) {
  if (!isPlainObject(value)) {
    return { ok: false, error: capabilityEvidenceInvalid('dap-info-invalid', `${field} must be a plain object`) };
  }
  const capabilities = {};
  for (const key of Object.keys(allowedMap)) capabilities[key] = false;
  for (const [key, rawValue] of Object.entries(value)) {
    if (!hasOwn(allowedMap, key)) {
      return {
        ok: false,
        error: capabilityConflict(`${field} reports capability ${key} not allowed by probe profile`, {
          field,
          capability: key,
          allowedCapabilities: { ...allowedMap },
        }),
      };
    }
    if (rawValue !== true && rawValue !== false) {
      return {
        ok: false,
        error: capabilityEvidenceInvalid('dap-info-invalid', `${field} capability ${key} must be a boolean`, { field, capability: key }),
      };
    }
    capabilities[key] = rawValue;
  }
  return { ok: true, capabilities };
}

function parseDapCapabilityNameList(value, allowedMap, field) {
  if (!Array.isArray(value)) {
    return { ok: false, error: capabilityEvidenceInvalid('dap-info-invalid', `${field} must be an array of capability names`) };
  }
  const capabilities = {};
  const seen = new Set();
  for (const key of Object.keys(allowedMap)) capabilities[key] = false;
  for (const rawName of value) {
    if (typeof rawName !== 'string' || !hasOwn(allowedMap, rawName)) {
      return {
        ok: false,
        error: capabilityConflict(`${field} reports capability ${String(rawName)} not allowed by probe profile`, {
          field,
          capability: typeof rawName === 'string' ? rawName : null,
          allowedCapabilities: { ...allowedMap },
        }),
      };
    }
    if (seen.has(rawName)) {
      return {
        ok: false,
        error: capabilityConflict(`${field} contains duplicate capability name ${rawName}`, {
          field,
          capability: rawName,
        }),
      };
    }
    seen.add(rawName);
    capabilities[rawName] = true;
  }
  return { ok: true, capabilities };
}

function parseDapCapsByteValue(raw, allowedMap) {
  let byte = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (/^0x[0-9A-Fa-f]{1,4}$/.test(text)) {
      byte = Number.parseInt(text.slice(2), 16);
    } else if (/^[0-9]{1,3}$/.test(text)) {
      byte = Number.parseInt(text, 10);
    } else if (/^[0-9A-Fa-f]{2}$/.test(text)) {
      byte = Number.parseInt(text, 16);
    } else if (/^[0-9A-Fa-f]{4}$/.test(text)) {
      // 兼容 DAP_Info 常见 2 字节十六进制回显（如 "0100"/"0001"）：取非零字节。
      const low = Number.parseInt(text.slice(0, 2), 16);
      const high = Number.parseInt(text.slice(2), 16);
      if (high === 0 && low !== 0) byte = low;
      else if (low === 0) byte = high;
      else byte = low | (high << 8);
    }
  }
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    return {
      ok: false,
      error: capabilityEvidenceInvalid('dap-info-invalid', 'dapInfo caps must be a byte integer or hex string', { field: 'caps' }),
    };
  }
  let allowedBits = 0;
  for (const key of Object.keys(allowedMap)) {
    if (hasOwn(DAP_INFO_CAPABILITY_BITS, key)) allowedBits |= DAP_INFO_CAPABILITY_BITS[key];
  }
  const unsupportedBits = byte & ~allowedBits;
  if (unsupportedBits !== 0) {
    return {
      ok: false,
      error: capabilityConflict('dapInfo reports capability bits not allowed by probe profile', {
        field: 'caps',
        caps: byte,
        unsupportedBits,
        allowedCapabilities: { ...allowedMap },
      }),
    };
  }
  const capabilities = {};
  for (const key of Object.keys(allowedMap)) {
    capabilities[key] = hasOwn(DAP_INFO_CAPABILITY_BITS, key)
      ? (byte & DAP_INFO_CAPABILITY_BITS[key]) !== 0
      : false;
  }
  return { ok: true, capabilities };
}

function parseDapInfoEvidence(value, allowedMap) {
  if (value === undefined || value === null) return { ok: true, present: false };
  if (!isPlainObject(value)) {
    return { ok: false, error: capabilityEvidenceInvalid('dap-info-invalid', 'dapInfo evidence must be a plain object') };
  }
  const unknownFields = Object.keys(value).filter((key) => !DAP_INFO_ALLOWED_FIELDS.includes(key));
  if (unknownFields.length > 0) {
    return {
      ok: false,
      error: capabilityEvidenceInvalid('dap-info-invalid', `dapInfo contains unsupported field ${unknownFields[0]}`, {
        field: unknownFields[0],
        fields: unknownFields,
      }),
    };
  }
  for (const key of DAP_INFO_TEXT_FIELDS) {
    if (!present(value, key)) continue;
    if (typeof value[key] !== 'string' || value[key].trim() === '') {
      return {
        ok: false,
        error: capabilityEvidenceInvalid('dap-info-invalid', `dapInfo ${key} must be a non-empty string`, { field: key }),
      };
    }
  }
  const candidates = [];
  if (present(value, 'caps')) {
    let parsedCaps;
    if (isPlainObject(value.caps)) {
      parsedCaps = parseDapCapabilityObject(value.caps, allowedMap, 'dapInfo.caps');
    } else if (Array.isArray(value.caps)) {
      parsedCaps = parseDapCapabilityNameList(value.caps, allowedMap, 'dapInfo.caps');
    } else {
      parsedCaps = parseDapCapsByteValue(value.caps, allowedMap);
    }
    if (!parsedCaps.ok) return parsedCaps;
    candidates.push(parsedCaps.capabilities);
  }
  if (present(value, 'capabilities')) {
    const parsed = isPlainObject(value.capabilities)
      ? parseDapCapabilityObject(value.capabilities, allowedMap, 'dapInfo.capabilities')
      : (Array.isArray(value.capabilities)
        ? parseDapCapabilityNameList(value.capabilities, allowedMap, 'dapInfo.capabilities')
        : parseDapCapabilityObject(value.capabilities, allowedMap, 'dapInfo.capabilities'));
    if (!parsed.ok) return parsed;
    candidates.push(parsed.capabilities);
  }
  if (present(value, 'swd') || present(value, 'jtag')) {
    const direct = {};
    for (const key of Object.keys(allowedMap)) {
      if (present(value, key)) direct[key] = value[key];
    }
    const parsed = parseDapCapabilityObject(direct, allowedMap, 'dapInfo');
    if (!parsed.ok) return parsed;
    candidates.push(parsed.capabilities);
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      error: capabilityEvidenceInvalid('dap-info-invalid', 'dapInfo requires caps, capabilities, swd or jtag capability evidence'),
    };
  }
  const merged = { ...candidates[0] };
  for (const candidate of candidates.slice(1)) {
    for (const key of Object.keys(merged)) {
      if (candidate[key] !== merged[key]) {
        return {
          ok: false,
          error: capabilityConflict(`dapInfo capability ${key} conflicts between evidence fields`, {
            field: 'dapInfo',
            capability: key,
            values: [merged[key], candidate[key]],
          }),
        };
      }
    }
  }
  return { ok: true, present: true, capabilities: Object.freeze(merged) };
}

function parseVerifiedCapabilitiesEvidence(value, allowedMap) {
  if (value === undefined || value === null) return { ok: true, present: false };
  if (!isPlainObject(value)) {
    return {
      ok: false,
      error: capabilityEvidenceInvalid('verified-capabilities-invalid', 'verifiedCapabilities evidence must be a plain object'),
    };
  }
  const capabilities = {};
  for (const key of Object.keys(allowedMap)) capabilities[key] = PROBE_CAPABILITY_UNKNOWN;
  for (const [key, rawValue] of Object.entries(value)) {
    if (!hasOwn(allowedMap, key)) {
      return {
        ok: false,
        error: capabilityConflict(`verifiedCapabilities reports capability ${key} not allowed by probe profile`, {
          field: 'verifiedCapabilities',
          capability: key,
          allowedCapabilities: { ...allowedMap },
        }),
      };
    }
    if (rawValue === true || rawValue === false) {
      capabilities[key] = rawValue;
    } else if (rawValue === PROBE_CAPABILITY_UNKNOWN || rawValue === PROBE_CAPABILITY_UNVERIFIED) {
      capabilities[key] = PROBE_CAPABILITY_UNKNOWN;
    } else {
      return {
        ok: false,
        error: capabilityEvidenceInvalid('verified-capabilities-invalid',
          `verifiedCapabilities ${key} must be true, false, unknown or unverified`, { field: 'verifiedCapabilities', capability: key }),
      };
    }
  }
  return { ok: true, present: true, capabilities: Object.freeze(capabilities) };
}

function defaultCapabilityEvidence(profile) {
  const allowedMap = allowedCapabilityMapOf(profile);
  const capabilities = {};
  for (const key of Object.keys(allowedMap)) capabilities[key] = PROBE_CAPABILITY_UNKNOWN;
  return {
    error: null,
    verifiedCapabilities: Object.freeze(capabilities),
    capabilityVerification: PROBE_CAPABILITY_UNVERIFIED,
    capabilitySource: null,
  };
}

function applyDeclaredCapabilityVerification(result, declaredVerification) {
  if (declaredVerification === null || result.error !== null) return result;
  if (declaredVerification === PROBE_CAPABILITY_VERIFIED && result.capabilityVerification !== PROBE_CAPABILITY_VERIFIED) {
    return {
      ...result,
      error: capabilityConflict('capabilityVerification=verified requires verified capability evidence', {
        fields: ['capabilityVerification'],
        capabilityVerification: declaredVerification,
      }),
    };
  }
  if (declaredVerification !== PROBE_CAPABILITY_VERIFIED && result.capabilityVerification === PROBE_CAPABILITY_VERIFIED) {
    return {
      ...result,
      error: capabilityConflict(`capabilityVerification=${declaredVerification} conflicts with verified capability evidence`, {
        fields: ['capabilityVerification'],
        capabilityVerification: declaredVerification,
      }),
    };
  }
  if (result.capabilityVerification !== PROBE_CAPABILITY_VERIFIED
    && declaredVerification === PROBE_CAPABILITY_UNKNOWN) {
    return { ...result, capabilityVerification: PROBE_CAPABILITY_UNKNOWN };
  }
  return result;
}

function collectCapabilityEvidence(readField, profile) {
  const state = defaultCapabilityEvidence(profile);
  const allowedMap = allowedCapabilityMapOf(profile);
  const dapRead = readField('dapInfo');
  const measuredRead = readField('verifiedCapabilities');
  const sourceRead = readField('capabilitySource');
  const verificationRead = readField('capabilityVerification');
  if (!dapRead.ok || !measuredRead.ok || !sourceRead.ok || !verificationRead.ok) return state;
  let declaredSource = null;
  if (sourceRead.present && sourceRead.value !== null && sourceRead.value !== undefined) {
    if (typeof sourceRead.value !== 'string' || !PROBE_CAPABILITY_SOURCES.includes(sourceRead.value)) {
      return {
        ...state,
        error: capabilityEvidenceInvalid('invalid-capability-source', 'capabilitySource must be dap-info or measured'),
      };
    }
    declaredSource = sourceRead.value;
  }
  let declaredVerification = null;
  if (verificationRead.present) {
    if (typeof verificationRead.value !== 'string'
      || ![PROBE_CAPABILITY_VERIFIED, PROBE_CAPABILITY_UNVERIFIED, PROBE_CAPABILITY_UNKNOWN].includes(verificationRead.value.trim().toLowerCase())) {
      return {
        ...state,
        error: capabilityEvidenceInvalid('invalid-capability-verification',
          'capabilityVerification must be verified, unverified or unknown'),
      };
    }
    declaredVerification = verificationRead.value.trim().toLowerCase();
  }
  const finish = (result) => applyDeclaredCapabilityVerification(result, declaredVerification);
  const dap = parseDapInfoEvidence(dapRead.present ? dapRead.value : undefined, allowedMap);
  if (!dap.ok) return { ...state, error: dap.error };
  if (dap.present && declaredSource !== null && declaredSource !== 'dap-info') {
    return finish({
      ...state,
      error: capabilityConflict('capabilitySource conflicts with dapInfo evidence', {
        fields: ['capabilitySource', 'dapInfo'],
        capabilitySource: declaredSource,
      }),
    });
  }
  const measured = parseVerifiedCapabilitiesEvidence(measuredRead.present ? measuredRead.value : undefined, allowedMap);
  if (!measured.ok) return { ...state, error: measured.error };
  if (!dap.present && declaredSource === 'dap-info' && measured.present) {
    return finish({
      ...state,
      error: capabilityConflict('capabilitySource=dap-info conflicts with measured capability evidence without dapInfo', {
        fields: ['capabilitySource', 'dapInfo'],
        capabilitySource: declaredSource,
      }),
    });
  }
  if (dap.present && measured.present) {
    const merged = {};
    for (const key of Object.keys(allowedMap)) {
      const dapValue = dap.capabilities[key];
      const measuredValue = measured.capabilities[key];
      if (typeof dapValue === 'boolean' && typeof measuredValue === 'boolean' && dapValue !== measuredValue) {
        return finish({
          ...state,
          error: capabilityConflict(`dapInfo and measured capability evidence conflict for ${key}`, {
            fields: ['dapInfo', 'verifiedCapabilities'],
            capability: key,
            values: [dapValue, measuredValue],
          }),
        });
      }
      merged[key] = typeof dapValue === 'boolean' ? dapValue : measuredValue;
    }
    return finish({
      error: null,
      verifiedCapabilities: Object.freeze(merged),
      capabilityVerification: PROBE_CAPABILITY_VERIFIED,
      capabilitySource: 'dap-info',
    });
  }
  if (dap.present) {
    return finish({
      error: null,
      verifiedCapabilities: dap.capabilities,
      capabilityVerification: PROBE_CAPABILITY_VERIFIED,
      capabilitySource: 'dap-info',
    });
  }
  if (measured.present) {
    const hasBoolean = Object.values(measured.capabilities).some((value) => typeof value === 'boolean');
    if (!hasBoolean) {
      if (declaredSource !== null) {
        return finish({
          ...state,
          error: capabilityEvidenceInvalid('capability-source-without-evidence',
            'capabilitySource requires verified capability evidence'),
        });
      }
      return finish(state);
    }
    return finish({
      error: null,
      verifiedCapabilities: measured.capabilities,
      capabilityVerification: PROBE_CAPABILITY_VERIFIED,
      // 仅实测证据（无 dapInfo）：上面的反向冲突检查已保证 declaredSource 只可能为 null 或 'measured'。
      capabilitySource: 'measured',
    });
  }
  if (declaredSource !== null) {
    return finish({
      ...state,
      error: capabilityEvidenceInvalid('capability-source-without-evidence',
        'capabilitySource requires dapInfo or verifiedCapabilities evidence'),
    });
  }
  return finish(state);
}

function analyzeCandidate(candidate, profile) {
  const entry = {
    raw: candidate,
    pathInfos: new Map(),
    pathKeys: new Set(),
    serialKeys: new Set(),
    serialSource: null,
    verifiedCapabilities: null,
    capabilityVerification: PROBE_CAPABILITY_UNVERIFIED,
    capabilitySource: null,
    primaryError: null,
    filtered: false,
    identity: null,
  };
  let sealedSnapshot;
  if (candidate !== null && (typeof candidate === 'object' || typeof candidate === 'function')) {
    sealedSnapshot = SEALED_CANDIDATES.get(candidate);
  }
  const trusted = sealedSnapshot !== undefined;
  const snapshot = trusted ? sealedSnapshot : buildRawSnapshot(candidate);
  const source = createSource(snapshot);
  if (!source.object) {
    entry.primaryError = probeBindingError('probe/invalid', 'invalid-descriptor', 'probe candidate must be a plain object');
    return entry;
  }
  if (source.keysError) {
    entry.primaryError = probeBindingError('probe/invalid', 'candidate-read-failed', 'probe candidate keys could not be read');
    return entry;
  }
  const readErrors = [];
  const readField = (field) => {
    if (!source.has(field)) return { ok: true, present: false, value: undefined };
    const record = source.read(field);
    if (!record.ok) {
      if (!readErrors.includes(field)) readErrors.push(field);
      return { ok: false, present: true, value: undefined };
    }
    return { ok: true, present: record.value !== undefined, value: record.value };
  };

  // dapInfo 是受信 provider 提供的 DAP_Info 能力证据，不再按注入字段拒绝；
  // capabilities/caps/features 等自报字段仍一律拒绝。
  const injectedFields = source.keys.filter((key) => key !== 'dapInfo' && INJECTED_PROBE_CAPABILITY_FIELDS.includes(key));
  const unknownFields = source.keys.filter((key) => !CMSIS_CANDIDATE_ALLOWED_FIELDS.includes(key)
    && !INJECTED_PROBE_CAPABILITY_FIELDS.includes(key));
  const pathOutcome = collectPathEvidence(readField, profile);
  for (const [key, info] of pathOutcome.pathInfos) {
    entry.pathInfos.set(key, info);
    entry.pathKeys.add(key);
  }
  const identityFieldError = validateCandidateIdentityFields(readField, entry.pathInfos);
  const serialOutcome = collectSerialEvidence(readField, profile);
  entry.serialKeys = serialOutcome.serialKeys;
  const serialMeta = collectSerialEvidenceMeta(readField, profile);
  entry.serialSource = serialMeta.serialSource;
  const readerFailure = collectReaderFailure(readField);
  const usbFactsError = validateUsbFacts(readField, profile);
  const capabilityOutcome = collectCapabilityEvidence(readField, profile);
  entry.verifiedCapabilities = capabilityOutcome.verifiedCapabilities;
  entry.capabilityVerification = capabilityOutcome.capabilityVerification;
  entry.capabilitySource = capabilityOutcome.capabilitySource;

  if (injectedFields.length > 0) {
    entry.primaryError = probeBindingError('probe/capability-injected', 'injected-probe-capability',
      `probe candidate must not inject capability field ${injectedFields[0]}`, { field: injectedFields[0], fields: injectedFields });
  } else if (unknownFields.length > 0) {
    entry.primaryError = probeBindingError('probe/invalid', 'invalid-candidate-field',
      `probe candidate contains unsupported field ${unknownFields[0]}`, { field: unknownFields[0], fields: unknownFields });
  } else if (readErrors.length > 0) {
    entry.primaryError = probeBindingError('probe/invalid', 'candidate-read-failed',
      `probe candidate field ${readErrors[0]} could not be read`, { field: readErrors[0], fields: readErrors });
  } else if (!trusted) {
    entry.primaryError = probeBindingError('probe/evidence-untrusted', 'provider-evidence-untrusted',
      'probe candidate must carry sealed evidence from trusted WinUSB provider');
  } else if (readerFailure.error !== null) {
    entry.primaryError = readerFailure.error;
  } else if (pathOutcome.error !== null) {
    entry.primaryError = pathOutcome.error;
  } else if (identityFieldError !== null) {
    entry.primaryError = identityFieldError;
  } else if (serialMeta.error !== null) {
    entry.primaryError = serialMeta.error;
  } else if (serialOutcome.error !== null) {
    entry.primaryError = serialOutcome.error;
  } else if (usbFactsError !== null) {
    entry.primaryError = usbFactsError;
  } else if (capabilityOutcome.error !== null) {
    entry.primaryError = capabilityOutcome.error;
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

function safeAnalyzeCandidate(candidate, profile) {
  try {
    return analyzeCandidate(candidate, profile);
  } catch (error) {
    const message = typeof error?.message === 'string' && error.message !== '' ? error.message : 'candidate read failed';
    return {
      raw: candidate,
      pathInfos: new Map(),
      pathKeys: new Set(),
      serialKeys: new Set(),
      serialSource: null,
      verifiedCapabilities: defaultCapabilityEvidence(profile).verifiedCapabilities,
      capabilityVerification: PROBE_CAPABILITY_UNVERIFIED,
      capabilitySource: null,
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
 * 纯同步绑定：候选必须是 `createCmsisDapV2Provider` 封存的 evidence token；裸候选仍会
 * 安全提取可用路径/序列号证据参与冲突统计，但自身以 provider-evidence-untrusted 拒绝。
 * 对完整候选集做路径/序列号/接口冲突统计，只返回唯一可证明的探针。
 */
export function bindCmsisDapV2Candidates(candidates, options = {}) {
  const optionsSnapshot = readPlainOptionsSnapshot(options, 'bind options', bindingArgumentError);
  const profile = present(optionsSnapshot, 'profile') && optionsSnapshot.profile !== undefined
    ? optionsSnapshot.profile
    : CMSIS_DAP_V2_PROBE_PROFILE;
  if (!Array.isArray(candidates)) throw bindingArgumentError('candidates-not-array', 'candidates must be an array');
  assertCmsisDapV2Profile(profile);
  const registry = createProbeRegistry([], { profile });
  for (let index = 0; index < candidates.length; index += 1) {
    if (!(index in candidates)) {
      throw bindingArgumentError('candidates-sparse', 'candidates must be a dense array without holes', { index });
    }
  }
  const entries = candidates.map((candidate) => safeAnalyzeCandidate(candidate, profile));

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
        identitySource: SERIAL_SOURCE_USB_DESCRIPTOR,
        verifiedCapabilities: entry.verifiedCapabilities,
        capabilityVerification: entry.capabilityVerification,
        capabilitySource: entry.capabilitySource,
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
      'CMSIS-DAP v2 枚举需要注入受信设备 provider；本模块不调用真实 USB/WinUSB 枚举入口') };
  }
  if (hasList) {
    if (typeof listDevices !== 'function') {
      return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-invalid',
        'listDevices 必须是受信 provider 创建的 listDevices') };
    }
    if (!TRUSTED_PROVIDERS.has(listDevices)) {
      return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-untrusted',
        'listDevices 必须来自 createCmsisDapV2Provider，裸候选函数不被信任') };
    }
    return { invoke: (...args) => listDevices(...args) };
  }
  if (typeof provider === 'function') {
    if (!TRUSTED_PROVIDERS.has(provider)) {
      return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-untrusted',
        'provider 函数必须来自 createCmsisDapV2Provider，裸候选函数不被信任') };
    }
    return { invoke: (...args) => provider(...args) };
  }
  if (isPlainObject(provider)) {
    if (!TRUSTED_PROVIDERS.has(provider)) {
      return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-untrusted',
        'provider 对象必须来自 createCmsisDapV2Provider，裸对象不被信任') };
    }
    let listFn;
    try {
      listFn = provider.listDevices;
    } catch {
      listFn = null;
    }
    if (typeof listFn !== 'function' || !TRUSTED_PROVIDERS.has(listFn)) {
      return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-untrusted',
        'provider.listDevices 必须是受信封存入口') };
    }
    return { invoke: (...args) => listFn(...args) };
  }
  return { error: enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-provider-invalid',
    'provider 必须是受信 provider 对象或函数') };
}

/**
 * 异步枚举入口：只调用受信 `provider`（由 createCmsisDapV2Provider 创建）或其受信
 * `listDevices` 函数。未注入或注入裸 provider 时返回结构化失败，绝不回退真实枚举或子进程；
 * provider 异常/非法返回/候选读取异常均转为结构化失败，不向调用方 reject。
 */
export async function enumerateCmsisDapV2Probes(options = {}) {
  if (!isPlainObject(options)) {
    return enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-options-invalid',
      'enumerate options must be a plain object');
  }
  let keys;
  try {
    keys = Object.keys(options);
  } catch {
    return enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-options-read-failed',
      'enumerate options could not be read');
  }
  const snapshot = Object.create(null);
  for (const key of keys) {
    try {
      snapshot[key] = options[key];
    } catch {
      return enumerationFailure('probe/enumeration-invalid', 'winusb-enumeration-options-read-failed',
        `enumerate options field ${key} could not be read`, { field: key });
    }
  }
  const listDevices = snapshot.listDevices ?? null;
  const provider = snapshot.provider ?? null;
  const profile = snapshot.profile ?? CMSIS_DAP_V2_PROBE_PROFILE;
  const signal = snapshot.signal ?? null;
  const resolved = resolveDeviceProvider({ listDevices, provider });
  if (resolved.error !== undefined) return resolved.error;
  let rawDevices;
  try {
    rawDevices = await resolved.invoke(signal === null || signal === undefined ? undefined : { signal });
  } catch (error) {
    const message = typeof error?.message === 'string' && error.message !== ''
      ? error.message.slice(0, 200)
      : 'unknown error';
    const reason = typeof error?.reason === 'string' && error.reason !== ''
      ? error.reason
      : 'winusb-enumeration-failed';
    const code = typeof error?.code === 'string' && error.code !== ''
      ? error.code
      : 'probe/enumeration-failed';
    return enumerationFailure(
      code,
      reason,
      `CMSIS-DAP v2 设备 provider 失败：${message}`,
      isPlainObject(error?.details) ? error.details : {},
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
