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
 * CMSIS descriptor 不变量由注册表统一强制：严格 WinUSB locator、vid/pid/mi 一致、
 * probeRef 与 VID/PID/序列号推导一致。profile.protocolCapabilities 只声明协议允许上限；
 * 设备已验证能力（verifiedCapabilities）只能来自受信 DAP_Info/实测，缺失时显式
 * unknown/unverified，兼容性判定对未满足必需已验证能力的设备 fail-closed。
 */

import { failure } from './operation-result.js';
import {
  WINUSB_STANDARD_INTERFACE_GUID,
  WINUSB_STANDARD_INTERFACE_NUMBER,
  parseWinUsbInterfacePath,
} from './winusb-device-path.js';

export const MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const USB_VID_PID_PATTERN = /^[0-9A-Fa-f]{4}$/;
const USB_JTAG_LOCATOR_PATTERN = /^usb-jtag:\/\/([0-9A-Fa-f]{4}):([0-9A-Fa-f]{4})\/([^/?#\s]+)$/i;
const PROBE_REF_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INTERFACE_NUMBER_PATTERN = /^[0-9A-Fa-f]{2}$/;
const HASH_HEX_PATTERN = /^[0-9A-Fa-f]{4}$/;
const SERIAL_SOURCE_USB_DESCRIPTOR = 'usb-device-descriptor';

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
};
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const upperOf = (value) => {
  const text = textOf(value);
  return text === null ? null : text.toUpperCase();
};
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const present = (object, key) => hasOwn(object, key) && object[key] !== undefined;

export const CMSIS_DAP_V2_TRANSPORT = 'winusb';
export const CMSIS_DAP_V2_PROTOCOL = 'cmsis-dap-v2';
export const CMSIS_DAP_V2_STANDARD_VENDOR_ID = '1209';
export const CMSIS_DAP_V2_STANDARD_PRODUCT_ID = '0001';
/** CMSIS-DAP 唯一序列号：只接受可见 ASCII 标识符，拒绝空串/空白/路径分隔符与控制字符。 */
export const CMSIS_DAP_V2_SERIAL_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/**
 * 设备能力状态：profile 只声明协议允许能力（protocolCapabilities）；设备描述符的
 * verifiedCapabilities 只能来自受信 DAP_Info 或实测，缺失时必须显式 unknown/unverified。
 */
export const PROBE_CAPABILITY_UNKNOWN = 'unknown';
export const PROBE_CAPABILITY_UNVERIFIED = 'unverified';
export const PROBE_CAPABILITY_VERIFIED = 'verified';
export const PROBE_CAPABILITY_SOURCES = Object.freeze(['dap-info', 'measured']);
export const CMSIS_DAP_V2_PROTOCOL_CAPABILITIES = Object.freeze({ swd: true, jtag: true });
const CMSIS_DAP_V2_CAPABILITIES = CMSIS_DAP_V2_PROTOCOL_CAPABILITIES;
const ESP32S3_PROTOCOL_CAPABILITIES = Object.freeze({ serial: true, jtag: true });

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
const CMSIS_DESCRIPTOR_ALLOWED_FIELDS = Object.freeze([
  'probeRef',
  'transport',
  'protocol',
  'vid',
  'vendorId',
  'pid',
  'productId',
  'serial',
  'serialNumber',
  'locator',
  'devicePath',
  'interfaceNumber',
  'capabilities',
  'verifiedCapabilities',
  'capabilityVerification',
  'capabilitySource',
  'physicalId',
  'identitySource',
]);
const PROFILE_CONFIG_KEYS = Object.freeze([
  'vendorId',
  'productId',
  'vid',
  'pid',
  'vidPidWhitelist',
  'interfaceNumbers',
  'interfaceGuids',
  'requiredUsbFacts',
]);

/** 当前唯一 ESP32-S3 真实探针 profile；通用校验只按 profile，不硬编码在类内部。 */
export const ESP32S3_PROBE_PROFILE = Object.freeze({
  id: 'esp32s3-usb-jtag',
  targetProfileRef: 'esp32s3',
  targetProfileRefs: Object.freeze(['esp32s3']),
  transport: 'usb-serial',
  protocol: 'esp-usb-jtag',
  vendorId: '303A',
  productId: '1001',
  serialPattern: MAC_PATTERN,
  identitySources: Object.freeze(['usb-serial-number', 'windows-pnp-composite-parent-mac']),
  protocolCapabilities: ESP32S3_PROTOCOL_CAPABILITIES,
  capabilities: ESP32S3_PROTOCOL_CAPABILITIES,
});

export const CMSIS_DAP_V2_OPENOCD_INTERFACE_CONFIG = 'interface/cmsis-dap.cfg';

export function injectedCapabilityFieldsOf(input) {
  if (!isPlainObject(input)) return [];
  return INJECTED_PROBE_CAPABILITY_FIELDS.filter((field) => hasOwn(input, field));
}

export function injectedCapabilityFieldOf(input) {
  return injectedCapabilityFieldsOf(input)[0] ?? null;
}

function sameCapabilities(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key]);
}

function profileConfigError(reason, message, details = {}) {
  const error = new TypeError(message);
  error.code = 'probe/invalid-profile-config';
  error.reason = reason;
  error.details = { ...details, reason };
  return error;
}

function profileInvariantError(reason, message, details = {}) {
  const error = new TypeError(message);
  error.code = 'probe/invalid-profile';
  error.reason = reason;
  error.details = { ...details, reason };
  return error;
}

function strictHex4(value, field) {
  if (typeof value !== 'string' || !HASH_HEX_PATTERN.test(value)) {
    throw profileConfigError('invalid-vid-pid', `${field} must be exactly 4 hex digits without whitespace`, { field });
  }
  return value.toUpperCase();
}

function resolveSinglePair(object, field = 'profile') {
  const vendorLong = present(object, 'vendorId');
  const vendorShort = present(object, 'vid');
  const productLong = present(object, 'productId');
  const productShort = present(object, 'pid');
  if (vendorLong && vendorShort) {
    throw profileConfigError('alias-conflict', `${field} must not provide both vendorId and vid`, { field });
  }
  if (productLong && productShort) {
    throw profileConfigError('alias-conflict', `${field} must not provide both productId and pid`, { field });
  }
  const vendorPresent = vendorLong || vendorShort;
  const productPresent = productLong || productShort;
  if (vendorPresent !== productPresent) {
    throw profileConfigError('incomplete-vid-pid', `${field} requires both vid and pid`, { field });
  }
  if (!vendorPresent) return null;
  if (vendorLong !== productLong) {
    throw profileConfigError('alias-conflict', `${field} must not mix vendorId/vid alias styles`, { field });
  }
  const vendorId = strictHex4(vendorLong ? object.vendorId : object.vid, 'vid');
  const productId = strictHex4(productLong ? object.productId : object.pid, 'pid');
  return Object.freeze({ vendorId, productId });
}

function readPlainOptions(object, label, errorFactory) {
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

function normalizeVidPidPair(pair, field = 'vidPidWhitelist') {
  let normalized;
  if (typeof pair === 'string') {
    const match = /^([0-9A-Fa-f]{4}):([0-9A-Fa-f]{4})$/.exec(pair);
    if (match === null) {
      throw profileConfigError('invalid-vid-pid', `${field} entry must be an exact 4-hex VID:PID pair`, { field });
    }
    normalized = Object.freeze({ vendorId: match[1].toUpperCase(), productId: match[2].toUpperCase() });
  } else if (isPlainObject(pair)) {
    const snapshot = readPlainOptions(pair, field, profileConfigError);
    const unknown = Object.keys(snapshot).filter((key) => !['vendorId', 'productId', 'vid', 'pid'].includes(key) && snapshot[key] !== undefined);
    if (unknown.length > 0) {
      throw profileConfigError('invalid-vid-pid', `${field} entry has unknown fields`, { field, unknown });
    }
    normalized = resolveSinglePair(snapshot, field);
    if (normalized === null) {
      throw profileConfigError('invalid-vid-pid', `${field} entry requires vid and pid`, { field });
    }
  } else {
    throw profileConfigError('invalid-vid-pid', `${field} entry must be a VID:PID string or plain object`, { field });
  }
  return normalized;
}

function normalizeVidPidWhitelist(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw profileConfigError('invalid-whitelist', 'vidPidWhitelist must be a non-empty array');
  }
  const unique = [];
  const seen = new Set();
  for (const entry of list) {
    const pair = normalizeVidPidPair(entry);
    const key = `${pair.vendorId}:${pair.productId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(pair);
  }
  return Object.freeze(unique);
}

function normalizeInterfaceNumbers(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw profileConfigError('invalid-interface-numbers', 'interfaceNumbers must be a non-empty array');
  }
  const result = [];
  for (const value of list) {
    let normalized;
    if (typeof value === 'number') {
      if (!Number.isInteger(value) || value < 0 || value > 255) {
        throw profileConfigError('invalid-interface-numbers', 'interfaceNumbers entries must be 2-hex strings or integers 0..255');
      }
      normalized = value.toString(16).toUpperCase().padStart(2, '0');
    } else if (typeof value === 'string' && INTERFACE_NUMBER_PATTERN.test(value)) {
      normalized = value.toUpperCase();
    } else {
      throw profileConfigError('invalid-interface-numbers', 'interfaceNumbers entries must be exact 2-hex strings without whitespace');
    }
    if (!result.includes(normalized)) result.push(normalized);
  }
  return Object.freeze(result);
}

function normalizeInterfaceGuids(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw profileConfigError('invalid-interface-guids', 'interfaceGuids must be a non-empty array');
  }
  const result = [];
  for (const value of list) {
    if (typeof value !== 'string') {
      throw profileConfigError('invalid-interface-guids', 'interfaceGuids entries must be UUID strings');
    }
    const normalized = value.toLowerCase();
    if (!GUID_PATTERN.test(normalized)) {
      throw profileConfigError('invalid-interface-guids', 'interfaceGuids entries must be bare hyphenated UUIDs');
    }
    if (!result.includes(normalized)) result.push(normalized);
  }
  return Object.freeze(result);
}

function normalizeRequiredUsbFacts(value) {
  if (!isPlainObject(value)) {
    throw profileConfigError('invalid-usb-facts', 'requiredUsbFacts must be a plain object with speed and maxPacketSize');
  }
  const snapshot = readPlainOptions(value, 'requiredUsbFacts', profileConfigError);
  const unknown = Object.keys(snapshot).filter((key) => !['speed', 'maxPacketSize'].includes(key) && snapshot[key] !== undefined);
  if (unknown.length > 0) {
    throw profileConfigError('invalid-usb-facts', 'requiredUsbFacts has unknown fields', { unknown });
  }
  const { speed, maxPacketSize } = snapshot;
  if (!Number.isInteger(speed) || speed < 0) {
    throw profileConfigError('invalid-usb-facts', 'requiredUsbFacts.speed must be a non-negative integer');
  }
  if (!Number.isInteger(maxPacketSize) || maxPacketSize <= 0) {
    throw profileConfigError('invalid-usb-facts', 'requiredUsbFacts.maxPacketSize must be a positive integer');
  }
  return Object.freeze({ speed, maxPacketSize });
}

/**
 * 构造 CMSIS-DAP v2 (WinUSB) profile。默认标准 1209:0001；可用 `vendorId/productId`
 * 覆盖单对，或用 `vidPidWhitelist` 配置多对（字符串 "VVVV:PPPP" 或 {vid,pid}/{vendorId,productId}）。
 * 只接受 plain object，拒绝别名冲突/混用/空白/非法值；配置错误抛结构化 TypeError。
 * 白名单只用于候选筛选，物理唯一性仍由序列号 + 路径冲突统计决定。
 */
export function createCmsisDapV2ProbeProfile(options) {
  if (options === undefined) options = {};
  const optionsSnapshot = readPlainOptions(options, 'CMSIS-DAP v2 profile options', profileConfigError);
  const unknownOptions = Object.keys(optionsSnapshot)
    .filter((key) => !PROFILE_CONFIG_KEYS.includes(key) && optionsSnapshot[key] !== undefined);
  if (unknownOptions.length > 0) {
    throw profileConfigError('unknown-option', 'CMSIS-DAP v2 profile options contain unknown fields', { unknown: unknownOptions });
  }
  const whitelistProvided = present(optionsSnapshot, 'vidPidWhitelist');
  const singleKeysPresent = ['vendorId', 'vid', 'productId', 'pid'].some((key) => present(optionsSnapshot, key));
  if (whitelistProvided && singleKeysPresent) {
    throw profileConfigError('mixed-vid-pid-config', 'vidPidWhitelist must not be mixed with single-pair VID/PID fields');
  }
  let whitelist;
  if (whitelistProvided) {
    whitelist = normalizeVidPidWhitelist(optionsSnapshot.vidPidWhitelist);
  } else {
    const pair = resolveSinglePair(optionsSnapshot, 'profile');
    whitelist = Object.freeze([pair ?? Object.freeze({
      vendorId: CMSIS_DAP_V2_STANDARD_VENDOR_ID,
      productId: CMSIS_DAP_V2_STANDARD_PRODUCT_ID,
    })]);
  }
  const interfaceNumbers = normalizeInterfaceNumbers(
    present(optionsSnapshot, 'interfaceNumbers')
      ? optionsSnapshot.interfaceNumbers
      : [WINUSB_STANDARD_INTERFACE_NUMBER],
  );
  const interfaceGuids = normalizeInterfaceGuids(
    present(optionsSnapshot, 'interfaceGuids')
      ? optionsSnapshot.interfaceGuids
      : [WINUSB_STANDARD_INTERFACE_GUID],
  );
  const requiredUsbFacts = normalizeRequiredUsbFacts(
    present(optionsSnapshot, 'requiredUsbFacts')
      ? optionsSnapshot.requiredUsbFacts
      : { speed: 3, maxPacketSize: 512 },
  );
  return Object.freeze({
    id: 'cmsis-dap-v2-winusb',
    transport: CMSIS_DAP_V2_TRANSPORT,
    protocol: CMSIS_DAP_V2_PROTOCOL,
    vendorId: whitelist[0].vendorId,
    productId: whitelist[0].productId,
    vidPidWhitelist: whitelist,
    serialPattern: CMSIS_DAP_V2_SERIAL_PATTERN,
    identitySources: Object.freeze([SERIAL_SOURCE_USB_DESCRIPTOR, 'winusb-device-path']),
    // protocolCapabilities 是协议允许上限；capabilities 仅为兼容旧读取者的同值别名，
    // 两者都不代表某台设备已经过 DAP_Info/实测验证。
    protocolCapabilities: CMSIS_DAP_V2_PROTOCOL_CAPABILITIES,
    capabilities: CMSIS_DAP_V2_CAPABILITIES,
    rejectInjectedCapabilities: true,
    requireStableSerial: true,
    serialSources: Object.freeze([SERIAL_SOURCE_USB_DESCRIPTOR]),
    interfaceNumbers,
    interfaceGuids,
    requiredUsbFacts,
    targetProfileRefs: Object.freeze(['stm32u5a5']),
    targetArchitectures: Object.freeze(['arm-cortex-m']),
    openOcdInterfaceConfig: CMSIS_DAP_V2_OPENOCD_INTERFACE_CONFIG,
  });
}

/** 通用 CMSIS-DAP v2 (WinUSB) 标准 profile（1209:0001、MI_00、USB 设备接口 GUID、High Speed MPS=512）。 */
export const CMSIS_DAP_V2_PROBE_PROFILE = createCmsisDapV2ProbeProfile();

export function probeProfileVidPidWhitelist(profile) {
  const raw = Array.isArray(profile?.vidPidWhitelist) && profile.vidPidWhitelist.length > 0
    ? profile.vidPidWhitelist
    : [{ vendorId: profile?.vendorId, productId: profile?.productId }];
  return raw.map((pair) => ({
    vendorId: upperOf(pair?.vendorId ?? pair?.vid),
    productId: upperOf(pair?.productId ?? pair?.pid),
  }));
}

function strictProfileWhitelist(profile) {
  let hasWhitelist;
  try {
    hasWhitelist = hasOwn(profile, 'vidPidWhitelist') && profile.vidPidWhitelist !== undefined;
  } catch {
    return null;
  }
  let entries;
  if (hasWhitelist) {
    let raw;
    try {
      raw = profile.vidPidWhitelist;
    } catch {
      return null;
    }
    if (!Array.isArray(raw) || raw.length === 0) return null;
    entries = raw;
  } else {
    entries = [{ vendorId: profile?.vendorId, productId: profile?.productId }];
  }
  if (entries.length === 0) return null;
  const result = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!isPlainObject(entry)) return null;
    let keys;
    try {
      keys = Object.keys(entry);
    } catch {
      return null;
    }
    const unknown = keys.filter((key) => !['vendorId', 'productId', 'vid', 'pid'].includes(key) && entry[key] !== undefined);
    if (unknown.length > 0) return null;
    let vendorLong;
    let vendorShort;
    let productLong;
    let productShort;
    try {
      vendorLong = present(entry, 'vendorId');
      vendorShort = present(entry, 'vid');
      productLong = present(entry, 'productId');
      productShort = present(entry, 'pid');
    } catch {
      return null;
    }
    if ((vendorLong && vendorShort) || (productLong && productShort)) return null;
    if ((vendorLong || vendorShort) !== (productLong || productShort)) return null;
    if (vendorLong !== productLong) return null;
    let vendorId;
    let productId;
    try {
      vendorId = vendorLong ? entry.vendorId : entry.vid;
      productId = productLong ? entry.productId : entry.pid;
    } catch {
      return null;
    }
    if (typeof vendorId !== 'string' || !HASH_HEX_PATTERN.test(vendorId)
      || typeof productId !== 'string' || !HASH_HEX_PATTERN.test(productId)) return null;
    const normalized = { vendorId: vendorId.toUpperCase(), productId: productId.toUpperCase() };
    const key = `${normalized.vendorId}:${normalized.productId}`;
    if (seen.has(key)) return null;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

export function probeProfileAllowsVidPid(profile, vid, pid) {
  const vendor = upperOf(vid);
  const product = upperOf(pid);
  if (vendor === null || product === null) return false;
  return probeProfileVidPidWhitelist(profile)
    .some((pair) => pair.vendorId === vendor && pair.productId === product);
}

function isCmsisProfileContext(profile) {
  if (!isPlainObject(profile)) return false;
  try {
    return profile.transport === CMSIS_DAP_V2_TRANSPORT
      || profile.protocol === CMSIS_DAP_V2_PROTOCOL
      || profile.id === 'cmsis-dap-v2-winusb';
  } catch {
    return true;
  }
}

/** 校验并返回可安全用于 CMSIS-DAP v2 绑定的 profile；错配或关闭安全开关一律结构化拒绝。 */
export function assertCmsisDapV2Profile(profile) {
  try {
    if (!isPlainObject(profile)
      || profile.transport !== CMSIS_DAP_V2_TRANSPORT
      || profile.protocol !== CMSIS_DAP_V2_PROTOCOL) {
      throw profileInvariantError('cmsis-profile-required', 'CMSIS-DAP v2 requires a winusb/cmsis-dap-v2 profile', {
        transport: isPlainObject(profile) ? profile.transport ?? null : null,
        protocol: isPlainObject(profile) ? profile.protocol ?? null : null,
      });
    }
    if (profile.id !== 'cmsis-dap-v2-winusb') {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile id must be cmsis-dap-v2-winusb');
    }
    if (profile.rejectInjectedCapabilities !== true) {
      throw profileInvariantError('cmsis-profile-unsafe', 'CMSIS-DAP v2 profile must reject injected capability fields');
    }
    if (profile.serialPattern !== CMSIS_DAP_V2_SERIAL_PATTERN) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile must use the canonical serialPattern');
    }
    const whitelist = strictProfileWhitelist(profile);
    if (whitelist === null) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile has an invalid VID/PID whitelist');
    }
    if (typeof profile.vendorId !== 'string' || typeof profile.productId !== 'string'
      || !HASH_HEX_PATTERN.test(profile.vendorId) || !HASH_HEX_PATTERN.test(profile.productId)
      || profile.vendorId.toUpperCase() !== whitelist[0].vendorId
      || profile.productId.toUpperCase() !== whitelist[0].productId) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile vendorId/productId must match whitelist head');
    }
    if (!Array.isArray(profile.interfaceNumbers) || profile.interfaceNumbers.length === 0
      || profile.interfaceNumbers.some((value) => typeof value !== 'string' || !/^[0-9A-F]{2}$/.test(value))) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile requires explicit uppercase interfaceNumbers allowlist');
    }
    if (!Array.isArray(profile.interfaceGuids) || profile.interfaceGuids.length === 0
      || profile.interfaceGuids.some((value) => typeof value !== 'string' || !GUID_PATTERN.test(value))) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile requires explicit lowercase interface GUID allowlist');
    }
    if (!isPlainObject(profile.requiredUsbFacts)
      || !Number.isInteger(profile.requiredUsbFacts.speed)
      || profile.requiredUsbFacts.speed < 0
      || !Number.isInteger(profile.requiredUsbFacts.maxPacketSize)
      || profile.requiredUsbFacts.maxPacketSize <= 0) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile requires valid requiredUsbFacts speed/maxPacketSize');
    }
    if (!Array.isArray(profile.serialSources)
      || profile.serialSources.length !== 1
      || profile.serialSources[0] !== SERIAL_SOURCE_USB_DESCRIPTOR) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile requires exactly usb-device-descriptor serial source');
    }
    if (profile.requireStableSerial !== true) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile requires requireStableSerial=true');
    }
    if (!Array.isArray(profile.identitySources)
      || profile.identitySources.length === 0
      || new Set(profile.identitySources).size !== profile.identitySources.length
      || !profile.identitySources.includes(SERIAL_SOURCE_USB_DESCRIPTOR)
      || profile.identitySources.some((value) => typeof value !== 'string'
        || !['usb-device-descriptor', 'winusb-device-path'].includes(value))) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile requires valid identitySources');
    }
    if (!isPlainObject(profile.protocolCapabilities)
      || !Object.isFrozen(profile.protocolCapabilities)
      || !sameCapabilities(profile.protocolCapabilities, CMSIS_DAP_V2_PROTOCOL_CAPABILITIES)) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile protocolCapabilities must match the frozen protocol allow-list');
    }
    if (!isPlainObject(profile.capabilities)
      || !Object.isFrozen(profile.capabilities)
      || !sameCapabilities(profile.capabilities, CMSIS_DAP_V2_PROTOCOL_CAPABILITIES)
      || !sameCapabilities(profile.protocolCapabilities, profile.capabilities)) {
      throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile capabilities must match the frozen protocol allow-list');
    }
    return profile;
  } catch (error) {
    if (error?.code === 'probe/invalid-profile') throw error;
    throw profileInvariantError('cmsis-profile-invalid', 'CMSIS-DAP v2 profile could not be read');
  }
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

/** CMSIS-DAP v2 稳定 probeRef：只由规范化 VID/PID/序列号推导，不接受调用方自造。 */
export function cmsisDapV2ProbeRefOf({ vid = null, pid = null, serial = null } = {}) {
  const vendor = upperOf(vid);
  const product = upperOf(pid);
  const serialText = upperOf(serial);
  if (vendor === null || product === null || serialText === null) return null;
  if (!HASH_HEX_PATTERN.test(vendor) || !HASH_HEX_PATTERN.test(product)) return null;
  if (!CMSIS_DAP_V2_SERIAL_PATTERN.test(serialText)) return null;
  return `winusb:${vendor}:${product}:${serialText}`;
}

/** 物理身份键：vid/pid/serial 三者齐全才生成；serial 统一大写 MAC/序列号。 */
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

function protocolCapabilitiesOf(profile) {
  if (!isPlainObject(profile)) return null;
  if (isPlainObject(profile.protocolCapabilities)) return profile.protocolCapabilities;
  return isPlainObject(profile.capabilities) ? profile.capabilities : null;
}

function capabilityValueOf(value) {
  if (value === true || value === false) return value;
  if (value === PROBE_CAPABILITY_UNKNOWN || value === PROBE_CAPABILITY_UNVERIFIED) {
    return PROBE_CAPABILITY_UNKNOWN;
  }
  return undefined;
}

function unknownVerifiedCapabilities(profile) {
  const allowed = protocolCapabilitiesOf(profile) ?? {};
  const capabilities = {};
  for (const key of Object.keys(allowed)) capabilities[key] = PROBE_CAPABILITY_UNKNOWN;
  return Object.freeze(capabilities);
}

function descriptorCapabilityError(code, reason, message, details = {}) {
  return { ok: false, code, reason, message, details: { ...details, reason } };
}

function normalizeVerifiedCapabilityEntries(rawCapabilities, allowed, subject = 'probe descriptor') {
  const normalized = {};
  for (const key of Object.keys(allowed)) normalized[key] = PROBE_CAPABILITY_UNKNOWN;
  if (rawCapabilities !== null) {
    for (const [key, rawValue] of Object.entries(rawCapabilities)) {
      if (!hasOwn(allowed, key)) {
        return descriptorCapabilityError('probe/capability-conflict', 'probe-capability-conflict',
          `${subject} capability ${key} is not allowed by its profile`,
          { capability: key, allowedCapabilities: { ...allowed } });
      }
      const value = capabilityValueOf(rawValue);
      if (value === undefined) {
        return descriptorCapabilityError('probe/capability-evidence-invalid', 'invalid-verified-capabilities',
          `${subject} verified capability ${key} must be true, false, unknown or unverified`,
          { field: 'verifiedCapabilities', capability: key });
      }
      normalized[key] = value;
    }
  }
  const frozen = Object.freeze(normalized);
  return {
    ok: true,
    value: frozen,
    hasBoolean: Object.values(frozen).some((value) => typeof value === 'boolean'),
  };
}

/**
 * 统一 CMSIS 能力证据状态域校验（描述符与兼容性判定共用）。
 * - 布尔 verified 能力必须显式 capabilityVerification=verified 且带合法 capabilitySource；
 * - 非法/空白 verification、非法 source、无证据 source、全 unknown 却声称 verified 一律拒绝；
 * - 绝不把旧 capabilities 别名当成已验证证据。
 */
function validateCapabilityStateFields(input, allowed, { subject = 'probe descriptor' } = {}) {
  const hasVerified = present(input, 'verifiedCapabilities');
  const hasVerification = present(input, 'capabilityVerification');
  const hasSource = present(input, 'capabilitySource');
  let rawCapabilities = null;
  if (hasVerified) {
    if (!isPlainObject(input.verifiedCapabilities)) {
      return descriptorCapabilityError('probe/capability-evidence-invalid', 'invalid-verified-capabilities',
        `${subject} verifiedCapabilities must be a plain object`);
    }
    rawCapabilities = input.verifiedCapabilities;
  }
  const normalized = normalizeVerifiedCapabilityEntries(rawCapabilities, allowed, subject);
  if (!normalized.ok) return normalized;
  const frozen = normalized.value;
  const hasBoolean = normalized.hasBoolean;
  let verification = null;
  if (hasVerification) {
    const rawVerification = input.capabilityVerification;
    if (typeof rawVerification !== 'string') {
      return descriptorCapabilityError('probe/capability-evidence-invalid', 'invalid-capability-verification',
        `${subject} capabilityVerification must be verified, unverified or unknown`);
    }
    const text = rawVerification.trim().toLowerCase();
    if (![PROBE_CAPABILITY_VERIFIED, PROBE_CAPABILITY_UNVERIFIED, PROBE_CAPABILITY_UNKNOWN].includes(text)) {
      return descriptorCapabilityError('probe/capability-evidence-invalid', 'invalid-capability-verification',
        `${subject} capabilityVerification must be verified, unverified or unknown`,
        { capabilityVerification: rawVerification });
    }
    verification = text;
  }
  let source = null;
  if (hasSource && input.capabilitySource !== null && input.capabilitySource !== undefined) {
    if (typeof input.capabilitySource !== 'string' || !PROBE_CAPABILITY_SOURCES.includes(input.capabilitySource)) {
      return descriptorCapabilityError('probe/capability-evidence-invalid', 'invalid-capability-source',
        `${subject} capabilitySource must be dap-info, measured or null`,
        { capabilitySource: input.capabilitySource });
    }
    source = input.capabilitySource;
  }
  if (hasBoolean) {
    if (verification === null) {
      return descriptorCapabilityError('probe/capability-evidence-invalid', 'invalid-capability-verification',
        `${subject} boolean verifiedCapabilities require explicit capabilityVerification=verified`);
    }
    if (verification !== PROBE_CAPABILITY_VERIFIED) {
      return descriptorCapabilityError('probe/capability-conflict', 'probe-capability-conflict',
        `${subject} capabilityVerification=${verification} conflicts with boolean verified capabilities`);
    }
    if (source === null) {
      return descriptorCapabilityError('probe/capability-conflict', 'probe-capability-conflict',
        `${subject} verified capabilities require capabilitySource dap-info or measured`);
    }
  } else {
    if (verification === PROBE_CAPABILITY_VERIFIED) {
      return descriptorCapabilityError('probe/capability-conflict', 'probe-capability-conflict',
        `${subject} capabilityVerification=verified requires boolean verified capabilities`);
    }
    if (source !== null) {
      return descriptorCapabilityError('probe/capability-evidence-invalid', 'capability-source-without-evidence',
        `${subject} capabilitySource requires verified capability evidence`);
    }
  }
  return {
    ok: true,
    value: {
      verifiedCapabilities: frozen,
      capabilityVerification: verification ?? (hasBoolean ? PROBE_CAPABILITY_VERIFIED : PROBE_CAPABILITY_UNVERIFIED),
      capabilitySource: source,
    },
  };
}

function normalizeDescriptorCapabilityState(input, profile) {
  const allowed = protocolCapabilitiesOf(profile) ?? {};
  const hasVerified = present(input, 'verifiedCapabilities');
  const hasCapabilities = present(input, 'capabilities');
  const hasVerification = present(input, 'capabilityVerification');
  const hasSource = present(input, 'capabilitySource');
  if (!hasVerified && !hasCapabilities && !hasVerification && !hasSource) {
    const unknown = unknownVerifiedCapabilities(profile);
    return {
      ok: true,
      value: {
        capabilities: unknown,
        verifiedCapabilities: unknown,
        capabilityVerification: PROBE_CAPABILITY_UNVERIFIED,
        capabilitySource: null,
      },
    };
  }
  if (hasCapabilities) {
    if (!isPlainObject(input.capabilities)) {
      return descriptorCapabilityError('probe/capability-evidence-invalid', 'invalid-verified-capabilities',
        'probe descriptor capabilities must be a plain object');
    }
    if (hasVerified && (!isPlainObject(input.verifiedCapabilities)
      || !sameCapabilities(input.capabilities, input.verifiedCapabilities))) {
      return descriptorCapabilityError('probe/capability-conflict', 'probe-capability-conflict',
        'probe descriptor capabilities conflicts with verifiedCapabilities',
        { fields: ['capabilities', 'verifiedCapabilities'] });
    }
    if (!hasVerified) {
      return descriptorCapabilityError('probe/capability-injected', 'injected-probe-capability',
        'probe descriptor must not inject capability field capabilities',
        { field: 'capabilities', fields: ['capabilities'] });
    }
  }
  const state = validateCapabilityStateFields(input, allowed, { subject: 'probe descriptor' });
  if (!state.ok) return state;
  return {
    ok: true,
    value: {
      capabilities: state.value.verifiedCapabilities,
      verifiedCapabilities: state.value.verifiedCapabilities,
      capabilityVerification: state.value.capabilityVerification,
      capabilitySource: state.value.capabilitySource,
    },
  };
}

function validateProbeDescriptor(input, profile) {
  try {
    return validateProbeDescriptorUnsafe(input, profile);
  } catch {
    return {
      ok: false,
      code: 'probe/invalid',
      reason: 'candidate-read-failed',
      message: 'probe descriptor fields could not be read',
      details: { reason: 'candidate-read-failed' },
    };
  }
}

function validateProbeDescriptorUnsafe(input, profile) {
  if (!isPlainObject(input)) {
    return { ok: false, code: 'probe/invalid', reason: 'invalid-descriptor', message: 'probe descriptor must be an object' };
  }
  const cmsisContext = isCmsisProfileContext(profile);
  if (cmsisContext) {
    try {
      assertCmsisDapV2Profile(profile);
    } catch (error) {
      return { ok: false, code: error.code ?? 'probe/invalid-profile', reason: error.reason ?? 'cmsis-profile-invalid', message: error.message, details: error.details ?? {} };
    }
  }
  if (profile.rejectInjectedCapabilities === true || cmsisContext) {
    const fields = injectedCapabilityFieldsOf(input);
    // 设备能力只能来自 DAP_Info/实测的 verifiedCapabilities；旧 capabilities 仅允许作为
    // verifiedCapabilities 的同值镜像透传，绝不能单独宣称设备能力（caps/dapInfo 等一律拒绝）。
    if (fields.length === 1 && fields[0] === 'capabilities' && isPlainObject(input.verifiedCapabilities)
      && !sameCapabilities(input.capabilities, input.verifiedCapabilities)) {
      return {
        ok: false,
        code: 'probe/capability-conflict',
        reason: 'probe-capability-conflict',
        message: 'probe descriptor capabilities conflicts with verifiedCapabilities',
        details: { fields: ['capabilities', 'verifiedCapabilities'], reason: 'probe-capability-conflict' },
      };
    }
    const verifiedCapabilityAlias = fields.length === 1
      && fields[0] === 'capabilities'
      && isPlainObject(input.verifiedCapabilities)
      && sameCapabilities(input.capabilities, input.verifiedCapabilities);
    if (fields.length > 0 && !verifiedCapabilityAlias) {
      return {
        ok: false,
        code: 'probe/capability-injected',
        reason: 'injected-probe-capability',
        message: `probe descriptor must not inject capability field ${fields[0]}`,
        details: { field: fields[0], fields },
      };
    }
  }
  if (cmsisContext) {
    const unknownFields = Object.keys(input).filter((key) => !CMSIS_DESCRIPTOR_ALLOWED_FIELDS.includes(key));
    if (unknownFields.length > 0) {
      return {
        ok: false,
        code: 'probe/invalid',
        reason: 'invalid-descriptor-field',
        message: `probe descriptor contains unsupported field ${unknownFields[0]}`,
        details: { field: unknownFields[0], fields: unknownFields },
      };
    }
    for (const [primary, alias, strictPattern] of [
      ['vid', 'vendorId', USB_VID_PID_PATTERN],
      ['pid', 'productId', USB_VID_PID_PATTERN],
      ['serial', 'serialNumber', CMSIS_DAP_V2_SERIAL_PATTERN],
    ]) {
      const provided = [];
      for (const field of [primary, alias]) {
        if (!present(input, field)) continue;
        const value = input[field];
        if (typeof value !== 'string' || value !== value.trim() || !strictPattern.test(value)) {
          return {
            ok: false,
            code: 'probe/identity-incomplete',
            reason: 'probe-identity-incomplete',
            message: `probe descriptor ${field} must be an exact value without whitespace`,
            details: { field },
          };
        }
        provided.push({ field, normalized: value.toUpperCase() });
      }
      if (provided.length === 2 && provided[0].normalized !== provided[1].normalized) {
        return {
          ok: false,
          code: 'probe/identity-mismatch',
          reason: 'descriptor-alias-conflict',
          message: `probe descriptor ${primary} conflicts with alias ${alias}`,
          details: { fields: [primary, alias] },
        };
      }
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
  const rawSerial = input.serial ?? input.serialNumber ?? (cmsisContext ? null : input.mac);
  const serial = upperOf(rawSerial);
  const paddedSerial = cmsisContext && typeof rawSerial === 'string' && rawSerial !== rawSerial.trim();
  if (serial === null || paddedSerial || !profile.serialPattern.test(serial)) {
    return {
      ok: false,
      code: 'probe/identity-incomplete',
      reason: 'probe-identity-incomplete',
      message: cmsisContext
        ? 'probe descriptor serial must be a non-empty CMSIS-DAP serial number'
        : 'probe descriptor serial must be a colon-separated MAC address',
      details: { field: 'serial', probeRef, protocol },
    };
  }
  let cmsisLocator = null;
  let cmsisInterfaceNumber = null;
  let cmsisIdentitySource = null;
  let cmsisCapabilityState = null;
  if (cmsisContext) {
    const checkedCapabilities = normalizeDescriptorCapabilityState(input, profile);
    if (!checkedCapabilities.ok) return checkedCapabilities;
    cmsisCapabilityState = checkedCapabilities.value;
    const rawLocator = input.locator;
    if (typeof rawLocator !== 'string') {
      return {
        ok: false,
        code: 'probe/invalid-path',
        reason: 'winusb-path-missing',
        message: 'CMSIS-DAP v2 descriptor requires a WinUSB device path locator',
        details: { field: 'locator', probeRef, protocol },
      };
    }
    const parsed = parseWinUsbInterfacePath(rawLocator, {
      interfaceGuids: profile.interfaceGuids,
      interfaceNumbers: profile.interfaceNumbers,
    });
    if (!parsed.ok) {
      return {
        ok: false,
        code: parsed.error.code,
        reason: parsed.error.reason,
        message: parsed.error.message,
        details: { ...parsed.error.details, field: 'locator', probeRef, protocol },
      };
    }
    if (parsed.value.vendorId !== vid || parsed.value.productId !== pid) {
      return {
        ok: false,
        code: 'probe/identity-mismatch',
        reason: 'locator-identity-mismatch',
        message: 'CMSIS-DAP v2 descriptor locator VID/PID does not match descriptor identity',
        details: { field: 'locator', probeRef, vid, pid, locatorVid: parsed.value.vendorId, locatorPid: parsed.value.productId },
      };
    }
    if (present(input, 'devicePath')) {
      if (typeof input.devicePath !== 'string' || input.devicePath !== rawLocator) {
        return {
          ok: false,
          code: 'probe/invalid-path',
          reason: 'winusb-path-conflict',
          message: 'CMSIS-DAP v2 descriptor devicePath must equal locator',
          details: { field: 'devicePath', probeRef },
        };
      }
    }
    if (present(input, 'interfaceNumber')) {
      if (typeof input.interfaceNumber !== 'string' || input.interfaceNumber.toUpperCase() !== parsed.value.interfaceNumber) {
        return {
          ok: false,
          code: 'probe/identity-mismatch',
          reason: 'winusb-interface-mismatch',
          message: 'CMSIS-DAP v2 descriptor interfaceNumber does not match locator MI',
          details: { field: 'interfaceNumber', probeRef },
        };
      }
    }
    const expectedRef = cmsisDapV2ProbeRefOf({ vid, pid, serial });
    if (probeRef !== expectedRef) {
      return {
        ok: false,
        code: 'probe/identity-invalid',
        reason: 'probe-ref-mismatch',
        message: `CMSIS-DAP v2 probeRef must be derived as ${expectedRef}`,
        details: { field: 'probeRef', probeRef, expectedRef },
      };
    }
    const physicalId = physicalIdOf({ vid, pid, serial, profile });
    if (present(input, 'physicalId') && input.physicalId !== physicalId) {
      return {
        ok: false,
        code: 'probe/identity-mismatch',
        reason: 'physical-id-mismatch',
        message: 'CMSIS-DAP v2 descriptor physicalId does not match identity',
        details: { field: 'physicalId', physicalId: input.physicalId, expected: physicalId },
      };
    }
    if (!present(input, 'identitySource')) {
      return {
        ok: false,
        code: 'probe/identity-invalid',
        reason: 'identity-source-missing',
        message: 'CMSIS-DAP v2 descriptor requires identitySource=usb-device-descriptor',
        details: { field: 'identitySource' },
      };
    }
    if (typeof input.identitySource !== 'string' || !profile.serialSources.includes(input.identitySource)) {
      return {
        ok: false,
        code: 'probe/identity-invalid',
        reason: 'identity-source-invalid',
        message: 'CMSIS-DAP v2 descriptor identitySource is not allowed by profile',
        details: { field: 'identitySource', identitySource: input.identitySource },
      };
    }
    cmsisLocator = rawLocator;
    cmsisInterfaceNumber = parsed.value.interfaceNumber;
    cmsisIdentitySource = input.identitySource;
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
      ...(cmsisCapabilityState === null
        ? { capabilities: profile.capabilities }
        : cmsisCapabilityState),
      ...(cmsisLocator === null ? {} : { locator: cmsisLocator }),
      ...(cmsisInterfaceNumber === null ? {} : { interfaceNumber: cmsisInterfaceNumber }),
      ...(cmsisIdentitySource === null ? {} : { identitySource: cmsisIdentitySource }),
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
 * 探针 profile/描述符与目标 profile 的动态兼容校验（纯数据，不构造适配器）。
 *
 * 约束：
 * - 目标 profile 在 debugBackend 声明所需探针 profile refs 与能力（如 U5 需要 SWD）；
 * - 探针必须显式给出可识别的 profile/协议/传输/能力，未知探针 fail closed；
 * - 不能因为旧版全局默认而把 ESP32-S3 USB-JTAG 探针放行给 STM32U5，反之亦然。
 * 返回 null 表示兼容，否则返回结构化问题 `{ code, reason, message, details }`。
 */
export function probeTargetCompatibilityProblem(probe, targetProfile) {
  try {
    return probeTargetCompatibilityProblemUnsafe(probe, targetProfile);
  } catch {
    return {
      code: 'device/unsupported',
      reason: 'probe-invalid',
      message: 'probe or target profile fields could not be read',
      details: { reason: 'probe-invalid' },
    };
  }
}

function probeTargetCompatibilityProblemUnsafe(probe, targetProfile) {
  const mismatch = (reason, message, details = {}) => ({
    code: 'device/unsupported',
    reason,
    message,
    details: { ...details, reason },
  });
  if (!isPlainObject(probe) || !isPlainObject(targetProfile)) {
    return mismatch('probe-target-mismatch', 'probe and targetProfile are required for dynamic OpenOCD assembly');
  }
  const binding = targetProfile.debugBackend;
  if (!isPlainObject(binding)) {
    return mismatch('target-backend-unconfigured', `target profile ${String(targetProfile.profileRef)} has no debugBackend binding`, {
      targetProfileRef: targetProfile.profileRef ?? null,
    });
  }
  const declaredIds = [probe.id, probe.probeProfileId, probe.probeProfileRef]
    .map((value) => textOf(value))
    .filter((value) => value !== null);
  if (new Set(declaredIds).size > 1) {
    return mismatch('probe-profile-conflict', 'probe declares conflicting probe profile identifiers', {
      probeProfileRefs: declaredIds,
    });
  }
  const explicitProfileId = declaredIds[0] ?? null;
  const transport = textOf(probe.transport) ?? textOf(probe.probeTransport);
  const protocol = textOf(probe.protocol) ?? textOf(probe.probeProtocol);
  const kind = textOf(probe.kind)?.toLowerCase() ?? null;
  const locatorText = textOf(probe.locator)?.toLowerCase() ?? '';
  const capabilities = isPlainObject(probe.capabilities) ? probe.capabilities : null;

  // 从实际字段识别探针 profile，不允许仅凭可伪造的 id 合成能力。
  const cmsisSignals = [
    protocol === CMSIS_DAP_V2_PROTOCOL,
    transport === CMSIS_DAP_V2_TRANSPORT,
    kind === CMSIS_DAP_V2_PROTOCOL || kind === 'cmsis-dap',
    locatorText.startsWith('winusb:'),
  ];
  const espSignals = [
    protocol === ESP32S3_PROBE_PROFILE.protocol,
    transport === ESP32S3_PROBE_PROFILE.transport,
    kind === 'usb-jtag' || kind === 'usb-serial-function',
    locatorText.startsWith('usb-jtag://'),
  ];
  const cmsisScore = cmsisSignals.filter(Boolean).length;
  const espScore = espSignals.filter(Boolean).length;
  let inferredProfileId = null;
  if (cmsisScore > 0 && espScore > 0) {
    return mismatch('probe-profile-conflict', 'probe mixes CMSIS-DAP and ESP32-S3 USB-JTAG transport/protocol fields', {
      targetProfileRef: targetProfile.profileRef ?? null,
      transport: transport ?? null,
      protocol: protocol ?? null,
      kind: kind ?? null,
    });
  }
  if (cmsisScore > 0) inferredProfileId = CMSIS_DAP_V2_PROBE_PROFILE.id;
  else if (espScore > 0) inferredProfileId = ESP32S3_PROBE_PROFILE.id;
  if (inferredProfileId === null) {
    return mismatch('probe-profile-unknown', 'probe does not declare a recognized probe profile/protocol for dynamic target assembly', {
      targetProfileRef: targetProfile.profileRef ?? null,
      transport: transport ?? null,
      protocol: protocol ?? null,
    });
  }
  if (explicitProfileId !== null && explicitProfileId !== inferredProfileId) {
    return mismatch('probe-profile-conflict', `probe profile identifier ${explicitProfileId} conflicts with declared transport/protocol (${inferredProfileId})`, {
      probeProfileRef: explicitProfileId,
      inferredProbeProfileRef: inferredProfileId,
      transport: transport ?? null,
      protocol: protocol ?? null,
    });
  }
  const targetRef = textOf(targetProfile.profileRef);
  const profileId = inferredProfileId;
  const expectedProfile = profileId === CMSIS_DAP_V2_PROBE_PROFILE.id
    ? CMSIS_DAP_V2_PROBE_PROFILE
    : ESP32S3_PROBE_PROFILE;
  if ((transport !== null && transport !== expectedProfile.transport)
    || (protocol !== null && protocol !== expectedProfile.protocol)) {
    return mismatch('probe-profile-conflict', `probe ${profileId} requires transport ${expectedProfile.transport} and protocol ${expectedProfile.protocol}`, {
      probeProfileRef: profileId,
      transport: transport ?? null,
      protocol: protocol ?? null,
      expectedTransport: expectedProfile.transport,
      expectedProtocol: expectedProfile.protocol,
    });
  }
  if (expectedProfile.targetArchitectures !== undefined) {
    const targetArch = textOf(targetProfile.arch);
    const profileArchs = expectedProfile.targetArchitectures;
    if (targetArch !== null && !profileArchs.includes(targetArch)) {
      return mismatch('probe-target-mismatch', `probe profile ${profileId} supports architecture ${profileArchs.join(', ')}, not ${targetArch}`, {
        probeProfileRef: profileId,
        targetProfileRef: targetProfile.profileRef ?? null,
        targetArchitecture: targetArch,
        supportedArchitectures: [...profileArchs],
      });
    }
  }
  const requiredProfileRefs = Array.isArray(binding.probeProfileRefs) ? binding.probeProfileRefs : [];
  if (requiredProfileRefs.length > 0 && !requiredProfileRefs.includes(profileId)) {
    return mismatch('probe-target-mismatch', `target profile ${targetRef} requires probe profile ${requiredProfileRefs.join(', ')}, got ${profileId}`, {
      probeProfileRef: profileId,
      targetProfileRef: targetRef,
      requiredProbeProfileRefs: [...requiredProfileRefs],
      probeTransport: transport,
      probeProtocol: protocol,
    });
  }
  const targetProfileRefs = Array.isArray(probe.targetProfileRefs)
    ? probe.targetProfileRefs.filter((ref) => typeof ref === 'string')
    : (textOf(probe.targetProfileRef) === null ? null : [textOf(probe.targetProfileRef)]);
  if (targetProfileRefs !== null && targetRef !== null && !targetProfileRefs.includes(targetRef)) {
    return mismatch('probe-target-profile-mismatch', `probe ${profileId} is not declared for target profile ${targetRef}`, {
      probeProfileRef: profileId,
      targetProfileRef: targetRef,
      declaredTargetProfileRefs: [...targetProfileRefs],
    });
  }
  const requiredCaps = isPlainObject(binding.requiredProbeCapabilities) ? binding.requiredProbeCapabilities : null;
  const profileAllowedCapabilities = protocolCapabilitiesOf(expectedProfile);
  const isStaticProfile = (() => {
    try {
      // 只允许规范静态 profile 常量本身享受协议允许能力豁免；普通无 probeRef 对象
      // 即使伪装 id/protocolCapabilities 也必须走设备已验证能力判定。
      return probe === expectedProfile;
    } catch {
      return false;
    }
  })();

  if (profileId === CMSIS_DAP_V2_PROBE_PROFILE.id && !isStaticProfile) {
    // 设备能力必须来自 DAP_Info/实测的已验证能力；profile 的 protocolCapabilities 只表示
    // 协议允许范围，绝不作为设备已验证能力兜底；旧 capabilities 别名也绝不升级为已验证。
    const hasVerifiedField = present(probe, 'verifiedCapabilities');
    const verifiedField = hasVerifiedField && isPlainObject(probe.verifiedCapabilities)
      ? probe.verifiedCapabilities
      : null;
    if (hasVerifiedField && verifiedField === null) {
      return mismatch('probe-capability-conflict', `probe ${profileId} verifiedCapabilities must be a plain object`, {
        probeProfileRef: profileId,
        targetProfileRef: targetRef,
      });
    }
    let legacyCapabilities = null;
    if (present(probe, 'capabilities')) {
      if (!isPlainObject(probe.capabilities)) {
        return mismatch('probe-capability-conflict', `probe ${profileId} capabilities must be a plain object`, {
          probeProfileRef: profileId,
          targetProfileRef: targetRef,
        });
      }
      legacyCapabilities = probe.capabilities;
    }
    if (verifiedField !== null && legacyCapabilities !== null && !sameCapabilities(legacyCapabilities, verifiedField)) {
      const differing = [...new Set([...Object.keys(legacyCapabilities), ...Object.keys(verifiedField)])]
        .find((key) => legacyCapabilities[key] !== verifiedField[key]);
      return mismatch('probe-capability-conflict', `probe ${profileId} capabilities conflict with verifiedCapabilities`, {
        probeProfileRef: profileId,
        targetProfileRef: targetRef,
        ...(differing === undefined ? {} : { capability: differing }),
        probeCapabilities: { ...legacyCapabilities },
        verifiedCapabilities: { ...verifiedField },
      });
    }
    if (legacyCapabilities !== null) {
      for (const [capability, rawValue] of Object.entries(legacyCapabilities)) {
        if (!isPlainObject(profileAllowedCapabilities) || !hasOwn(profileAllowedCapabilities, capability)) {
          return mismatch('probe-capability-conflict', `probe ${profileId} capability ${capability} is not allowed by its registered profile`, {
            probeProfileRef: profileId,
            targetProfileRef: targetRef,
            capability,
            allowedCapabilities: isPlainObject(profileAllowedCapabilities) ? { ...profileAllowedCapabilities } : null,
          });
        }
        if (capabilityValueOf(rawValue) === undefined) {
          return mismatch('probe-capability-conflict', `probe ${profileId} capability ${capability} must be true, false, unknown or unverified`, {
            probeProfileRef: profileId,
            targetProfileRef: targetRef,
            capability,
            value: rawValue,
          });
        }
      }
    }
    const state = validateCapabilityStateFields(probe, isPlainObject(profileAllowedCapabilities) ? profileAllowedCapabilities : {},
      { subject: `probe ${profileId}` });
    if (!state.ok) {
      return mismatch(state.reason, state.message, {
        probeProfileRef: profileId,
        targetProfileRef: targetRef,
        ...(state.details ?? {}),
      });
    }
    const verifiedCapabilities = state.value.verifiedCapabilities;
    if (requiredCaps !== null) {
      for (const [capability, required] of Object.entries(requiredCaps)) {
        if (required !== true) continue;
        const verifiedValue = state.value.capabilityVerification === PROBE_CAPABILITY_VERIFIED
          ? capabilityValueOf(verifiedCapabilities[capability])
          : undefined;
        if (verifiedValue !== true) {
          return mismatch('probe-capability-missing', `probe ${profileId} does not have verified required capability ${capability} for ${targetRef}`, {
            probeProfileRef: profileId,
            targetProfileRef: targetRef,
            requiredCapability: capability,
            probeCapabilities: legacyCapabilities === null ? null : { ...legacyCapabilities },
            verifiedCapabilities: verifiedField === null ? null : { ...verifiedField },
            capabilityVerification: state.value.capabilityVerification,
            capabilitySource: state.value.capabilitySource,
          });
        }
      }
    }
    return null;
  }

  const legacyResolvedCapabilities = isStaticProfile
    ? profileAllowedCapabilities
    : (capabilities ?? (
      targetRef === ESP32S3_PROBE_PROFILE.targetProfileRef ? expectedProfile.capabilities : null
    ));
  if (requiredCaps !== null) {
    for (const [capability, required] of Object.entries(requiredCaps)) {
      if (required !== true) continue;
      if (!isPlainObject(legacyResolvedCapabilities) || legacyResolvedCapabilities[capability] !== true) {
        return mismatch('probe-capability-missing', `probe ${profileId} does not provide required capability ${capability} for ${targetRef}`, {
          probeProfileRef: profileId,
          targetProfileRef: targetRef,
          requiredCapability: capability,
          probeCapabilities: isPlainObject(capabilities) ? { ...capabilities } : null,
        });
      }
    }
  }
  if (capabilities !== null && expectedProfile.capabilities !== undefined
    && Object.entries(profileAllowedCapabilities ?? expectedProfile.capabilities).some(([key, value]) => capabilities[key] !== value)) {
    return mismatch('probe-capability-conflict', `probe ${profileId} capabilities conflict with its registered profile capabilities`, {
      probeProfileRef: profileId,
      targetProfileRef: targetRef,
      probeCapabilities: { ...capabilities },
      expectedCapabilities: { ...(profileAllowedCapabilities ?? expectedProfile.capabilities) },
    });
  }
  return null;
}

export function probeProfileSupportsTarget(probe, targetProfile) {
  return probeTargetCompatibilityProblem(probe, targetProfile) === null;
}

export function assertProbeTargetCompatibility(probe, targetProfile) {
  const problem = probeTargetCompatibilityProblem(probe, targetProfile);
  if (problem !== null) {
    const error = new TypeError(problem.message);
    error.code = problem.code;
    error.reason = problem.reason;
    error.details = problem.details;
    throw error;
  }
  return true;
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
    if (isCmsisProfileContext(profile)) assertCmsisDapV2Profile(profile);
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
