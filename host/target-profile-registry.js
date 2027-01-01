/**
 * 目标配置注册表（L1，纯描述/校验，不创建进程、不连接探针）。
 *
 * 具名目标 profile：
 * - `esp32s3`：Xtensa ESP32-S3（既有）；
 * - `arm-cortex-m`：Cortex-M 通用基类（抽象，供具体 ARM 目标继承元数据）；
 * - `stm32u5a5`：STM32U5A5（Cortex-M33，DBGMCU DEV_ID 0x481）。
 *
 * 目标描述区分 chip 描述与 arch；内存读区、寄存器名与 fault 寄存器直接复用
 * debug-tools-contract 的冻结事实，identityVerifier 为纯内存只读校验。
 * STM32U5A5 额外携带 OpenOCD 绑定、TrustZone/RDP/访问域与 Bank/页大小配置；
 * 这些只是纯数据与纯校验，不启动 OpenOCD、不访问探针或真实目录。
 */

import { failure } from './operation-result.js';
import { MAC_PATTERN } from './probe-registry.js';
import {
  DEBUG_READ_RANGES,
  DEBUG_REGISTER_NAMES,
  registerNameHasSideEffect,
} from './debug-tools-contract.js';

export const TARGET_PROFILE_ESP32S3 = 'esp32s3';
export const TARGET_ARCH_XTENSA = 'xtensa';
export const TARGET_ARCH_ARM_CORTEX_M = 'arm-cortex-m';
export const TARGET_ARCH_VALUES = Object.freeze([TARGET_ARCH_XTENSA, TARGET_ARCH_ARM_CORTEX_M]);
export const TARGET_PROFILE_ARM_CORTEX_M = 'arm-cortex-m';
export const TARGET_PROFILE_STM32U5A5 = 'stm32u5a5';

export const ESP32S3_FAULT_REGISTER_NAMES = Object.freeze(['epc1', 'exccause', 'excvaddr']);
export const ESP32S3_TASK_SYMBOL_NAMES = Object.freeze(['pxCurrentTCBs', 'pxCurrentTCB']);
// Cortex-M4（如 stm32f4x）没有 TrustZone 的 SFSR/SFAR；按目标架构拆分，
// 避免把仅 ARMv8-M Security Extension 才有的寄存器列进 M4 fault 快照。
export const ARM_CORTEX_M4_FAULT_REGISTER_NAMES = Object.freeze([
  'cfsr', 'hfsr', 'mmfar', 'bfar', 'dfsr',
]);
export const ARM_CORTEX_M33_FAULT_REGISTER_NAMES = Object.freeze([
  'cfsr', 'hfsr', 'mmfar', 'bfar', 'dfsr', 'sfsr', 'sfar',
]);
export const ARM_CORTEX_M_FAULT_REGISTER_NAMES = ARM_CORTEX_M33_FAULT_REGISTER_NAMES;
export const ARM_CORTEX_M_REGISTER_NAMES = Object.freeze([
  'pc', 'lr', 'sp', 'psr', 'xpsr', 'msp', 'psp', 'msplim', 'psplim',
  'primask', 'basepri', 'faultmask', 'control',
  'r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12',
]);
export const ARM_CORTEX_M_SERIAL_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const ARM_CORTEX_M_TASK_SYMBOL_NAMES = Object.freeze(['pxCurrentTCB', 'pxCurrentTCBs']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const upperOf = (value) => {
  const text = textOf(value);
  return text === null ? null : text.toUpperCase();
};
const MAC_IN_TEXT = /([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})/;
const SERIAL_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const hexWordOf = (value) => {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff) {
    return `0x${value.toString(16)}`;
  }
  const text = textOf(value)?.toLowerCase() ?? null;
  if (text === null || !/^0x[0-9a-f]{1,8}$/.test(text)) return null;
  return text;
};
const hexWordNumber = (value) => {
  const text = hexWordOf(value);
  return text === null ? null : Number.parseInt(text.slice(2), 16) >>> 0;
};
const canonicalDeviceIdPrefix = (prefix) => `${prefix}:`;

const MEMORY_REGIONS = Object.freeze(DEBUG_READ_RANGES.map((range) => Object.freeze({
  start: range.start,
  end: range.end,
  label: range.label,
})));

const REGISTER_SCHEMA = Object.freeze({
  names: DEBUG_REGISTER_NAMES,
  faultRegisters: ESP32S3_FAULT_REGISTER_NAMES,
  hasSideEffect: registerNameHasSideEffect,
});

const ARM_CORTEX_M_REGISTER_SCHEMA = Object.freeze({
  // fault 寄存器必须同时出现在 names 中，inspect/capture 预检才与实际读取路径一致。
  names: Object.freeze([...ARM_CORTEX_M_REGISTER_NAMES, ...ARM_CORTEX_M_FAULT_REGISTER_NAMES]),
  faultRegisters: ARM_CORTEX_M_FAULT_REGISTER_NAMES,
  hasSideEffect: registerNameHasSideEffect,
});

/* ─────────────────────────── STM32U5A5 纯配置事实 ─────────────────────────── */

export const STM32U5A5_CHIP_NAME = 'STM32U5A5';
export const STM32U5A5_DBGMCU_REGISTER = '0xe0044000';
export const STM32U5A5_DEV_ID = 0x481;
export const STM32U5A5_DBGMCU_DEV_ID = 0x481;
export const STM32U5A5_UID_BASE = 0x0bfa0700;
export const STM32U5A5_DEV_ID_HEX = '0x481';
export const STM32U5A5_DEVICE_ID = STM32U5A5_DEV_ID;
export const STM32U5A5_CHIP_ID = STM32U5A5_DEV_ID;

export const STM32U5A5_CHIP_IDENTITY = Object.freeze({
  source: 'memory-register',
  register: STM32U5A5_DBGMCU_REGISTER,
  width: 32,
  mask: '0xfff',
  maskValue: 0xfff,
  ids: Object.freeze({ [STM32U5A5_DEV_ID_HEX]: TARGET_PROFILE_STM32U5A5 }),
});

export const STM32U5A5_FLASH_BASE = 0x08000000;
export const STM32U5A5_FLASH_SIZE = 0x400000;
export const STM32U5A5_FLASH_PAGE_SIZE = 0x2000;
export const STM32U5A5_FLASH_BANK_SIZE = 0x200000;
export const STM32U5A5_UID_REGISTER = '0x0bfa0700';
export const STM32U5A5_UID_WIDTH = 12;
export const STM32U5A5_FLASH_OPTR_REGISTER = '0x40022040';

export const STM32U5A5_FLASH_BANKS = Object.freeze([
  Object.freeze({
    index: 0,
    id: 'bank1',
    name: 'bank1',
    start: STM32U5A5_FLASH_BASE,
    end: STM32U5A5_FLASH_BASE + STM32U5A5_FLASH_BANK_SIZE,
    size: STM32U5A5_FLASH_BANK_SIZE,
    pageSize: STM32U5A5_FLASH_PAGE_SIZE,
    pageCount: STM32U5A5_FLASH_BANK_SIZE / STM32U5A5_FLASH_PAGE_SIZE,
  }),
  Object.freeze({
    index: 1,
    id: 'bank2',
    name: 'bank2',
    start: STM32U5A5_FLASH_BASE + STM32U5A5_FLASH_BANK_SIZE,
    end: STM32U5A5_FLASH_BASE + STM32U5A5_FLASH_SIZE,
    size: STM32U5A5_FLASH_BANK_SIZE,
    pageSize: STM32U5A5_FLASH_PAGE_SIZE,
    pageCount: STM32U5A5_FLASH_BANK_SIZE / STM32U5A5_FLASH_PAGE_SIZE,
  }),
]);

export const STM32U5A5_BANKS = STM32U5A5_FLASH_BANKS;
export const STM32U5A5_PAGE_SIZE = STM32U5A5_FLASH_PAGE_SIZE;

export const STM32U5A5_FLASH_CONFIG = Object.freeze({
  base: STM32U5A5_FLASH_BASE,
  size: STM32U5A5_FLASH_SIZE,
  pageSize: STM32U5A5_FLASH_PAGE_SIZE,
  bankCount: STM32U5A5_FLASH_BANKS.length,
  dualBank: true,
  banks: STM32U5A5_FLASH_BANKS,
});

export const STM32U5A5_ACCESS_DOMAINS = Object.freeze(['secure', 'non-secure']);

export const STM32U5A5_TRUSTZONE_CONFIG = Object.freeze({
  supported: true,
  tzenOptionBit: 31,
  accessDomains: STM32U5A5_ACCESS_DOMAINS,
  defaultAccessDomain: 'secure',
  secureAccessPort: 0,
  nonSecureAccessPort: 1,
});

export const STM32U5A5_RDP_LEVELS = Object.freeze(['rdp0', 'rdp0.5', 'rdp1', 'rdp2']);

// STM32U5 FLASH_OPTR.RDP 编码：0xAA=Level0，0x55=Level0.5，0xBB=Level1，0xCC=Level2。
// Level 0.5 是独立级别，绝不折叠成 Level 1；缺少已实证的调试/回归能力前按 fail-closed
// 建模为禁止调试与写入（仅允许后续显式回归策略）。
export const STM32U5A5_RDP_CONFIG = Object.freeze({
  supported: true,
  register: '0x40022040',
  levels: Object.freeze({
    rdp0: Object.freeze({ level: 0, debugAllowed: true, flashWriteAllowed: true }),
    'rdp0.5': Object.freeze({ level: 0.5, debugAllowed: false, flashWriteAllowed: false }),
    rdp1: Object.freeze({ level: 1, debugAllowed: true, flashWriteAllowed: false }),
    rdp2: Object.freeze({ level: 2, debugAllowed: false, flashWriteAllowed: false }),
  }),
});

export const STM32U5A5_ACCESS_DOMAIN_CONFIG = Object.freeze({
  supportedDomains: STM32U5A5_ACCESS_DOMAINS,
  defaultDomain: 'secure',
  secureAccessPort: 0,
  nonSecureAccessPort: 1,
});

export const STM32U5A5_SECURITY_CONFIG = Object.freeze({
  trustZone: STM32U5A5_TRUSTZONE_CONFIG,
  rdp: STM32U5A5_RDP_CONFIG,
  accessDomain: STM32U5A5_ACCESS_DOMAIN_CONFIG,
});

export const STM32U5A5_MEMORY_REGIONS = Object.freeze([
  Object.freeze({ start: STM32U5A5_FLASH_BASE, end: STM32U5A5_FLASH_BASE + STM32U5A5_FLASH_SIZE, label: 'flash' }),
  Object.freeze({ start: 0x20000000, end: 0x200c0000, label: 'sram' }),
  Object.freeze({ start: 0x28000000, end: 0x28010000, label: 'sram4' }),
]);

function targetFailure(code, reason, message, details = {}) {
  const body = failure(code, message, { details: { ...details, reason } });
  return {
    ...body,
    error: { ...body.error, reason },
    reason,
  };
}

function profileError(code, reason, message, details = {}) {
  const error = new TypeError(message);
  error.code = code;
  error.reason = reason;
  error.details = { ...details, reason };
  return error;
}

/* ─────────────────────────── 身份描述与校验 ─────────────────────────── */

/**
 * 由 profile 的 deviceRef 形状解析设备身份。
 * - esp32s3 风格（idKind=mac）：必须是指定的完整 MAC；
 * - Cortex-M/STM32U5 风格（idKind=serial）：接受受限 ASCII 序列号。
 * 非法返回 null。
 */
export function parseTargetDeviceRef(deviceRef, profile = ESP32S3_TARGET_PROFILE) {
  const text = textOf(deviceRef);
  if (text === null || !isPlainObject(profile)) return null;
  const pattern = profile.chip?.deviceRefPattern;
  if (!(pattern instanceof RegExp)) return null;
  const match = pattern.exec(text);
  if (match === null) return null;
  const idKind = textOf(profile.chip?.deviceRefIdKind) ?? 'mac';
  if (idKind === 'mac') {
    const mac = upperOf(match[1]);
    if (mac === null || !MAC_PATTERN.test(mac)) return null;
    return { deviceId: `${profile.chip.deviceIdPrefix}:${mac}`, mac };
  }
  if (idKind === 'serial') {
    const serial = textOf(match[1]);
    const serialPattern = profile.chip?.serialPattern instanceof RegExp
      ? profile.chip.serialPattern
      : SERIAL_PATTERN;
    if (serial === null || serial !== match[1] || !serialPattern.test(serial)) return null;
    const canonical = serial.toUpperCase();
    return { deviceId: `${profile.chip.deviceIdPrefix}:${canonical}`, serial: canonical };
  }
  return null;
}

function macOfValue(value) {
  const text = textOf(value);
  if (text === null) return null;
  if (MAC_PATTERN.test(text)) return text.toUpperCase();
  const match = MAC_IN_TEXT.exec(text);
  return match === null ? null : match[1].toUpperCase();
}

function probeMacOfValue(probe) {
  if (!isPlainObject(probe)) return null;
  for (const key of ['mac', 'serial', 'serialNumber', 'probeMac']) {
    const mac = macOfValue(probe[key]);
    if (mac !== null) return mac;
  }
  for (const key of ['locator', 'deviceId']) {
    const mac = macOfValue(probe[key]);
    if (mac !== null) return mac;
  }
  return null;
}

/** ESP32-S3 目标身份校验（纯只读，不创建会话/进程）。 */
export function verifyEsp32S3Identity({
  deviceRef = null,
  target = null,
  probe = null,
  expectedMac = null,
} = {}) {
  let parsedDevice = null;
  if (deviceRef !== null && deviceRef !== undefined) {
    parsedDevice = parseTargetDeviceRef(deviceRef);
    if (parsedDevice === null) {
      return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
        'deviceRef is not a valid esp32s3:<MAC> identity', { deviceRef });
    }
  }
  const targetMac = parsedDevice?.mac
    ?? macOfValue(expectedMac)
    ?? macOfValue(target?.mac)
    ?? macOfValue(target?.deviceId)
    ?? macOfValue(target?.deviceRef);
  if (targetMac === null) {
    return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
      'target identity requires a full MAC address', {
        deviceRef: deviceRef ?? null,
        target: isPlainObject(target) ? { mac: target.mac ?? null, deviceId: target.deviceId ?? null } : null,
      });
  }
  const probeMac = probeMacOfValue(probe);
  if (probeMac === null) {
    return targetFailure('target/identity-incomplete', 'probe-identity-incomplete',
      'probe identity cannot be verified without a full MAC address', {
        probeRef: textOf(probe?.probeRef),
        targetMac,
      });
  }
  if (probeMac !== targetMac) {
    return targetFailure('target/identity-mismatch', 'target-identity-mismatch',
      `probe MAC ${probeMac} does not match target MAC ${targetMac}`, {
        expected: `esp32s3:${targetMac}`,
        actual: probeMac,
        targetMac,
        probeMac,
        probeRef: textOf(probe?.probeRef),
      });
  }
  return {
    ok: true,
    deviceId: `esp32s3:${targetMac}`,
    mac: targetMac,
    probeMac,
    probeRef: textOf(probe?.probeRef),
  };
}

function serialOfValue(value) {
  const text = textOf(value);
  return text !== null && SERIAL_PATTERN.test(text) ? text : null;
}

function probeSerialOfValue(probe) {
  if (!isPlainObject(probe)) return null;
  for (const key of ['serial', 'serialNumber', 'mac', 'probeSerial']) {
    const serial = serialOfValue(probe[key]);
    if (serial !== null) return serial;
  }
  return null;
}

function canonicalSerialOf(value, prefix) {
  const text = textOf(value);
  if (text === null) return null;
  const upper = text.toUpperCase();
  const withPrefix = `${prefix.toUpperCase()}:`;
  const token = upper.startsWith(withPrefix) ? upper.slice(withPrefix.length) : upper;
  const pattern = prefix === TARGET_PROFILE_ARM_CORTEX_M ? ARM_CORTEX_M_SERIAL_PATTERN : SERIAL_PATTERN;
  return pattern.test(token) ? token : null;
}

const STM32U5A5_UID_PATTERN = /^[0-9A-Fa-f]{24}$/;

/** STM32U5 96-bit UID 严格规范化：仅接受 24 位十六进制（可带 stm32u5a5: 前缀）。 */
function canonicalUidOf(value) {
  const text = textOf(value);
  if (text === null) return null;
  const upper = text.toUpperCase();
  const withPrefix = `${TARGET_PROFILE_STM32U5A5.toUpperCase()}:`;
  const token = upper.startsWith(withPrefix) ? upper.slice(withPrefix.length) : upper;
  if (!STM32U5A5_UID_PATTERN.test(token)) return null;
  return token.toUpperCase();
}

function observedDevIdOf(input, target = null) {
  const values = [];
  for (const key of ['dbgmcuDevId', 'observedDevId']) {
    if (input !== null && typeof input === 'object' && input[key] !== undefined && input[key] !== null) {
      values.push({ field: `input.${key}`, raw: input[key] });
    }
  }
  if (target !== null && typeof target === 'object') {
    for (const key of ['devId', 'dbgmcuDevId', 'observedDevId']) {
      if (target[key] !== undefined && target[key] !== null) {
        values.push({ field: `target.${key}`, raw: target[key] });
      }
    }
  }
  return values;
}

function targetSerialOf(target, prefix, keys) {
  if (!isPlainObject(target)) return null;
  for (const key of keys) {
    const serial = canonicalSerialOf(target[key], prefix);
    if (serial !== null) return serial;
  }
  return null;
}

export function verifyArmCortexMIdentity({
  deviceRef = null,
  target = null,
  probe = null,
  expectedSerial = null,
  dbgmcuDevId = null,
  observedDevId = null,
} = {}) {
  const observedRaw = dbgmcuDevId ?? observedDevId ?? target?.devId ?? target?.dbgmcuDevId ?? null;
  if (observedRaw !== null && observedRaw !== undefined) {
    return targetFailure('target/device-id-mismatch', 'arm-cortex-m-device-id-mismatch',
      `arm-cortex-m generic profile cannot verify a concrete DEV_ID ${String(observedRaw)} without a concrete target profile`, {
        observedDevIdRaw: observedRaw,
      });
  }
  let parsedDevice = null;
  if (deviceRef !== null && deviceRef !== undefined) {
    parsedDevice = parseTargetDeviceRef(deviceRef, ARM_CORTEX_M_TARGET_PROFILE);
    if (parsedDevice === null) {
      return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
        'deviceRef is not a valid arm-cortex-m:<serial> identity', { deviceRef });
    }
    parsedDevice = { serial: canonicalSerialOf(parsedDevice.serial, TARGET_PROFILE_ARM_CORTEX_M), deviceId: parsedDevice.deviceId };
    if (parsedDevice.serial === null) {
      return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
        'deviceRef is not a valid arm-cortex-m:<serial> identity', { deviceRef });
    }
  }
  const targetSerial = parsedDevice?.serial
    ?? canonicalSerialOf(expectedSerial, TARGET_PROFILE_ARM_CORTEX_M)
    ?? targetSerialOf(target, TARGET_PROFILE_ARM_CORTEX_M, ['serial', 'serialNumber', 'uid', 'targetUid', 'deviceId', 'deviceRef']);
  if (targetSerial === null) {
    return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
      'target identity requires a non-empty serial', {
        deviceRef: deviceRef ?? null,
        target: isPlainObject(target) ? { serial: target.serial ?? null, deviceId: target.deviceId ?? null } : null,
      });
  }
  const probeSerial = canonicalSerialOf(probe?.probeSerial ?? probe?.serial ?? probe?.serialNumber ?? probe?.mac, TARGET_PROFILE_ARM_CORTEX_M);
  if (probe !== null && probe !== undefined && probeSerial === null) {
    return targetFailure('target/identity-incomplete', 'probe-identity-incomplete',
      'arm-cortex-m probe identity cannot be verified without a serial', {
        probeRef: textOf(probe?.probeRef),
        targetSerial,
      });
  }
  return {
    ok: true,
    deviceId: `${TARGET_PROFILE_ARM_CORTEX_M}:${targetSerial}`,
    serial: targetSerial,
    targetSerial,
    ...(probeSerial === null ? {} : { probeSerial }),
    probeRef: textOf(probe?.probeRef),
  };
}

export function verifyStm32U5A5Identity({
  deviceRef = null,
  target = null,
  probe = null,
  expectedSerial = null,
  dbgmcuDevId = null,
  observedDevId = null,
  uid = null,
} = {}) {
  // 所有 DEV_ID 别名全量校验；任一非法或冲突都拒绝。
  for (const entry of observedDevIdOf({ dbgmcuDevId, observedDevId }, target)) {
    const observed = hexWordNumber(entry.raw);
    if (observed === null || observed !== STM32U5A5_DEV_ID) {
      return targetFailure('target/device-id-mismatch', 'stm32u5a5-device-id-mismatch',
        `STM32U5A5 requires DBGMCU DEV_ID ${STM32U5A5_DEV_ID_HEX}, observed ${String(entry.raw)} (${entry.field})`, {
          expectedDevId: STM32U5A5_DEV_ID_HEX,
          expectedDevIdValue: STM32U5A5_DEV_ID,
          field: entry.field,
          observedDevId: observed === null ? null : `0x${observed.toString(16)}`,
          observedDevIdRaw: entry.raw,
        });
    }
  }
  const candidates = [];
  const add = (source, value) => {
    if (value === null || value === undefined) return true;
    const text = typeof value === 'string' ? value.trim() : value;
    if (typeof text !== 'string' || text === '') return false;
    const normalized = canonicalUidOf(text);
    if (normalized === null) return false;
    candidates.push({ source, uid: normalized });
    return true;
  };
  if (deviceRef !== null && deviceRef !== undefined) {
    const parsedDevice = parseTargetDeviceRef(deviceRef, STM32U5A5_TARGET_PROFILE);
    if (parsedDevice === null) {
      return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
        'deviceRef is not a valid stm32u5a5:<24-hex-uid> identity', { deviceRef });
    }
    add('deviceRef', parsedDevice.deviceId);
  }
  if (!add('uid', uid) || !add('expectedSerial', expectedSerial)) {
    return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
      'STM32U5A5 target UID must be a 24-hex-digit 96-bit unique device instance', {
        uid: uid ?? null,
        expectedSerial: expectedSerial ?? null,
      });
  }
  if (isPlainObject(target)) {
    for (const key of ['uid', 'uidHex', 'targetUid', 'serial', 'serialNumber', 'deviceId', 'deviceRef']) {
      if (target[key] === undefined || target[key] === null) continue;
      if (!add(`target.${key}`, target[key])) {
        return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
          `STM32U5A5 target.${key} must be a 24-hex-digit 96-bit UID`, {
            field: key,
            value: target[key],
          });
      }
    }
  }
  const distinct = [...new Set(candidates.map((entry) => entry.uid))];
  if (distinct.length > 1) {
    return targetFailure('target/identity-mismatch', 'stm32u5a5-uid-mismatch',
      'STM32U5A5 deviceRef/uid inputs disagree on the 96-bit target UID', {
        candidates,
      });
  }
  const targetUid = distinct.length === 1 ? distinct[0] : null;
  if (targetUid === null) {
    return targetFailure('target/identity-incomplete', 'target-identity-incomplete',
      'STM32U5A5 target identity requires a target UID (96-bit unique device instance)', {
        deviceRef: deviceRef ?? null,
        target: isPlainObject(target) ? { uid: target.uid ?? null, deviceId: target.deviceId ?? null } : null,
      });
  }
  const probeSerial = canonicalSerialOf(probe?.probeSerial ?? probe?.serial ?? probe?.serialNumber ?? probe?.mac, TARGET_PROFILE_STM32U5A5);
  if (probe !== null && probe !== undefined && probeSerial === null) {
    return targetFailure('target/identity-incomplete', 'probe-identity-incomplete',
      'STM32U5A5 probe identity cannot be verified without a serial', {
        probeRef: textOf(probe?.probeRef),
        targetUid,
      });
  }
  return {
    ok: true,
    deviceId: `${TARGET_PROFILE_STM32U5A5}:${targetUid}`,
    serial: targetUid,
    uid: targetUid,
    targetUid,
    targetSerial: targetUid,
    ...(probeSerial === null ? {} : { probeSerial }),
    probeRef: textOf(probe?.probeRef),
    devId: STM32U5A5_DEV_ID,
    devIdHex: STM32U5A5_DEV_ID_HEX,
    deviceName: STM32U5A5_CHIP_NAME,
  };
}

/* ─────────────────────────── 具名目标 profile ─────────────────────────── */

export const ESP32S3_TARGET_PROFILE = Object.freeze({
  profileRef: TARGET_PROFILE_ESP32S3,
  arch: TARGET_ARCH_XTENSA,
  chip: Object.freeze({
    name: TARGET_PROFILE_ESP32S3,
    model: 'ESP32-S3',
    deviceIdPrefix: TARGET_PROFILE_ESP32S3,
    deviceRefIdKind: 'mac',
    deviceRefPattern: new RegExp(`^${TARGET_PROFILE_ESP32S3}:([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})$`, 'i'),
    taskSymbolNames: ESP32S3_TASK_SYMBOL_NAMES,
  }),
  memoryRegions: MEMORY_REGIONS,
  registerSchema: REGISTER_SCHEMA,
  identityVerifier: verifyEsp32S3Identity,
  debugBackend: Object.freeze({
    backend: 'openocd',
    profile: 'esp32-jtag',
    transport: 'jtag',
    targetChip: TARGET_PROFILE_ESP32S3,
    targetName: 'esp32s3.cpu0',
    boardConfig: 'board/esp32s3-builtin.cfg',
    probeProfileRefs: Object.freeze(['esp32s3-usb-jtag']),
    requiredProbeCapabilities: Object.freeze({ jtag: true }),
  }),
});

export const ARM_CORTEX_M_TARGET_PROFILE = Object.freeze({
  profileRef: TARGET_PROFILE_ARM_CORTEX_M,
  arch: TARGET_ARCH_ARM_CORTEX_M,
  abstract: true,
  baseProfileRef: null,
  chip: Object.freeze({
    name: TARGET_PROFILE_ARM_CORTEX_M,
    model: 'ARM Cortex-M',
    deviceIdPrefix: TARGET_PROFILE_ARM_CORTEX_M,
    deviceRefIdKind: 'serial',
    deviceRefPattern: new RegExp(`^arm-cortex-m:(${ARM_CORTEX_M_SERIAL_PATTERN.source.slice(1, -1)})$`, 'i'),
    serialPattern: ARM_CORTEX_M_SERIAL_PATTERN,
    core: 'cortex-m',
    taskSymbolNames: ARM_CORTEX_M_TASK_SYMBOL_NAMES,
  }),
  memoryRegions: Object.freeze([
    Object.freeze({ start: 0x20000000, end: 0x20080000, label: 'sram' }),
  ]),
  registerSchema: ARM_CORTEX_M_REGISTER_SCHEMA,
  identityVerifier: verifyArmCortexMIdentity,
  debugBackend: Object.freeze({
    backend: 'openocd',
    profile: 'swd',
    transport: 'swd',
    targetChip: TARGET_PROFILE_ARM_CORTEX_M,
    targetName: 'cortex_m.cpu',
    targetConfig: 'target/cortex_m.cfg',
    interfaceConfig: 'interface/cmsis-dap.cfg',
    probeProfileRefs: Object.freeze(['cmsis-dap-v2-winusb']),
    requiredProbeCapabilities: Object.freeze({ swd: true }),
  }),
});

export const STM32U5A5_TARGET_PROFILE = Object.freeze({
  profileRef: TARGET_PROFILE_STM32U5A5,
  arch: TARGET_ARCH_ARM_CORTEX_M,
  baseProfileRef: TARGET_PROFILE_ARM_CORTEX_M,
  chip: Object.freeze({
    name: TARGET_PROFILE_STM32U5A5,
    model: STM32U5A5_CHIP_NAME,
    displayName: STM32U5A5_CHIP_NAME,
    deviceIdPrefix: TARGET_PROFILE_STM32U5A5,
    deviceRefIdKind: 'serial',
    deviceRefPattern: new RegExp(`^${TARGET_PROFILE_STM32U5A5}:([0-9A-Fa-f]{24})$`, 'i'),
    serialPattern: /^[0-9A-Fa-f]{24}$/,
    core: 'cortex-m33',
    coreArchitecture: TARGET_ARCH_ARM_CORTEX_M,
    dbgmcuRegister: STM32U5A5_DBGMCU_REGISTER,
    dbgmcuDevId: STM32U5A5_DEV_ID,
    dbgmcuDevIdHex: STM32U5A5_DEV_ID_HEX,
    deviceId: STM32U5A5_DEV_ID,
    chipName: STM32U5A5_CHIP_NAME,
    deviceName: STM32U5A5_CHIP_NAME,
    fullName: STM32U5A5_CHIP_NAME,
    taskSymbolNames: ARM_CORTEX_M_TASK_SYMBOL_NAMES,
  }),
  memoryRegions: STM32U5A5_MEMORY_REGIONS,
  registerSchema: ARM_CORTEX_M_REGISTER_SCHEMA,
  identityVerifier: verifyStm32U5A5Identity,
  flash: STM32U5A5_FLASH_CONFIG,
  security: STM32U5A5_SECURITY_CONFIG,
  debugBackend: Object.freeze({
    backend: 'openocd',
    profile: 'swd',
    transport: 'swd',
    targetChip: TARGET_PROFILE_STM32U5A5,
    targetName: 'stm32u5x.cpu',
    targetConfig: 'target/stm32u5x.cfg',
    interfaceConfig: 'interface/cmsis-dap.cfg',
    chipIdentity: STM32U5A5_CHIP_IDENTITY,
    probeProfileRefs: Object.freeze(['cmsis-dap-v2-winusb']),
    requiredProbeCapabilities: Object.freeze({ swd: true }),
  }),
});

/* ─────────────────────────── U5 访问策略/Flash 布局校验 ─────────────────────────── */

// STM32U5 FLASH_OPTR.RDP 编码：0xAA=Level0，0x55=Level0.5（独立级别，fail-closed），
// 0xBB=Level1，0xCC=Level2；其他值（含 0xEE）一律非法。
const RDP_ALIASES = new Map([
  ['rdp0', 'rdp0'], ['level0', 'rdp0'], ['0', 'rdp0'], ['0x0', 'rdp0'], ['0x00', 'rdp0'], ['0xaa', 'rdp0'],
  ['rdp0.5', 'rdp0.5'], ['level0.5', 'rdp0.5'], ['0.5', 'rdp0.5'], ['0x55', 'rdp0.5'], ['rdp05', 'rdp0.5'],
  ['rdp1', 'rdp1'], ['level1', 'rdp1'], ['1', 'rdp1'], ['0x1', 'rdp1'], ['0x01', 'rdp1'], ['0xbb', 'rdp1'],
  ['rdp2', 'rdp2'], ['level2', 'rdp2'], ['2', 'rdp2'], ['0x2', 'rdp2'], ['0x02', 'rdp2'], ['0xcc', 'rdp2'],
]);

export function rdpLevelFromFlashOptr(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) return null;
  const byte = value & 0xff;
  if (byte === 0xaa) return 'rdp0';
  if (byte === 0x55) return 'rdp0.5';
  if (byte === 0xbb) return 'rdp1';
  if (byte === 0xcc) return 'rdp2';
  return null;
}

function normalizeRdpLevel(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (value === 0) return 'rdp0';
    if (value === 0.5) return 'rdp0.5';
    if (value === 1) return 'rdp1';
    if (value === 2) return 'rdp2';
    if (value === 0xaa) return 'rdp0';
    if (value === 0x55) return 'rdp0.5';
    if (value === 0xbb) return 'rdp1';
    if (value === 0xcc) return 'rdp2';
    return null;
  }
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  const key = raw.replace(/[\s_-]+/g, '');
  const byCompact = RDP_ALIASES.get(key);
  if (byCompact !== undefined) return byCompact;
  if (/^0x[0-9a-f]{1,2}$/.test(raw)) return rdpLevelFromFlashOptr(Number.parseInt(raw.slice(2), 16));
  return RDP_ALIASES.get(raw) ?? null;
}

function normalizeAccessDomain(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (key === 'secure' || key === 's' || key === 'domain-secure' || key === 'secure-domain') return 'secure';
  if (key === 'non-secure' || key === 'nonsecure' || key === 'ns' || key === 'nonsecure-domain') return 'non-secure';
  return null;
}

const OPERATION_ALIASES = Object.freeze({
  debug: 'debug',
  open: 'debug',
  attach: 'debug',
  read: 'read',
  reset: 'reset',
  halt: 'debug',
  resume: 'debug',
  flash: 'flash',
  write: 'write',
  erase: 'erase',
  regression: 'regression',
  'rdp1-regression': 'regression',
  'rdp1regression': 'regression',
  'flash-regression': 'regression',
});

function normalizePolicyOperation(value) {
  if (value === undefined || value === null) return 'debug';
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if (key === '') return null;
  return OPERATION_ALIASES[key] ?? null;
}

/**
 * STM32U5A5 TrustZone / RDP / 访问域策略校验（纯函数，返回结构化成功或失败）。
 */
export function validateStm32U5A5AccessPolicy(input = {}) {
  if (!isPlainObject(input)) {
    return targetFailure('target/invalid-access-policy', 'access-policy-invalid',
      'STM32U5A5 access policy must be an object');
  }
  const allowedKeys = new Set([
    'operation', 'action', 'intent',
    'rdpLevel', 'rdp', 'readoutProtection',
    'trustZone', 'tzen', 'trustZoneEnabled',
    'accessDomain', 'domain',
    'nonSecureEnabled', 'secureEnabled',
    'allowedDomains', 'accessDomains',
    'allowRdp1Regression',
    'dbgmcuDevId', 'observedDevId', 'chipDevId', 'devId',
  ]);
  const unknownKeys = Object.keys(input).filter((key) => !allowedKeys.has(key));
  if (unknownKeys.length > 0) {
    return targetFailure('target/invalid-access-policy', 'access-policy-unknown-field',
      `STM32U5A5 access policy contains unknown field(s): ${unknownKeys.join(', ')}`, {
        unknownFields: unknownKeys,
      });
  }
  const aliasValue = (keys, normalize, label) => {
    const present = keys.filter((key) => input[key] !== undefined && input[key] !== null);
    if (present.length === 0) return { missing: true, value: null };
    let firstRaw = null;
    let first = null;
    for (const key of present) {
      const raw = input[key];
      const normalized = normalize(raw);
      if (normalized === null) return { invalid: true, raw, key };
      if (firstRaw === null) {
        firstRaw = normalized;
        first = normalized;
      } else if (normalized !== first) {
        return { conflict: true, keys: present };
      }
    }
    return { value: first, raw: input[present[0]] };
  };
  const operationPick = aliasValue(['operation', 'action', 'intent'], normalizePolicyOperation, 'operation');
  if (operationPick.missing) {
    return targetFailure('target/invalid-access-policy', 'operation-required',
      'STM32U5A5 access policy requires an explicit operation');
  }
  if (operationPick.invalid) {
    return targetFailure('target/invalid-access-policy', 'operation-invalid',
      `unsupported STM32U5A5 access operation ${String(operationPick.raw)}`, {
        supported: Object.keys(OPERATION_ALIASES),
      });
  }
  if (operationPick.conflict) {
    return targetFailure('target/invalid-access-policy', 'access-policy-conflict',
      'STM32U5A5 access policy operation aliases conflict', { fields: operationPick.keys });
  }
  const operation = operationPick.value;
  // 所有提供的 DEV_ID 别名都参与一致性校验；任一别名非法或与 0x481 冲突即拒绝，
  // 绝不按“取第一个非空”掩盖矛盾输入。
  const devIdKeys = ['dbgmcuDevId', 'observedDevId', 'chipDevId', 'devId'];
  const devIdPresent = devIdKeys.filter((key) => input[key] !== undefined && input[key] !== null);
  let devIdRaw = null;
  for (const key of devIdPresent) {
    const raw = input[key];
    const observed = hexWordNumber(raw);
    if (observed === null || observed !== STM32U5A5_DEV_ID) {
      return targetFailure('target/device-id-mismatch', 'stm32u5a5-device-id-mismatch',
        `STM32U5A5 requires DBGMCU DEV_ID ${STM32U5A5_DEV_ID_HEX}, observed ${String(raw)} (${key})`, {
          expectedDevId: STM32U5A5_DEV_ID_HEX,
          field: key,
          observedDevId: observed === null ? null : `0x${observed.toString(16)}`,
          observedDevIdRaw: devIdPresent.length > 1 ? { [key]: raw } : raw,
        });
    }
    if (devIdRaw === null) devIdRaw = raw;
  }
  const rdpPick = aliasValue(['rdpLevel', 'rdp', 'readoutProtection'], normalizeRdpLevel, 'rdpLevel');
  if (rdpPick.missing) {
    return targetFailure('target/invalid-access-policy', 'rdp-level-required',
      'STM32U5A5 access policy requires an explicit RDP level');
  }
  if (rdpPick.invalid) {
    return targetFailure('target/invalid-access-policy', 'rdp-level-invalid',
      `unsupported STM32U5A5 RDP level ${String(rdpPick.raw)}`, {
        supported: STM32U5A5_RDP_LEVELS,
      });
  }
  if (rdpPick.conflict) {
    return targetFailure('target/invalid-access-policy', 'access-policy-conflict',
      'STM32U5A5 access policy RDP aliases conflict', { fields: rdpPick.keys });
  }
  const rdpLevel = rdpPick.value;
  const tzPresent = ['trustZone', 'tzen', 'trustZoneEnabled'].filter((key) => input[key] !== undefined && input[key] !== null);
  if (tzPresent.length === 0) {
    return targetFailure('target/invalid-access-policy', 'trustzone-state-required',
      'STM32U5A5 access policy requires an explicit trustZone state');
  }
  const normalizeTrustZone = (value) => {
    if (typeof value === 'boolean') return { enabled: value, object: null };
    if (!isPlainObject(value)) return null;
    const allowedTzKeys = new Set(['enabled', 'tzen', 'state', 'accessDomain', 'domain', 'nonSecureEnabled', 'secureEnabled']);
    if (Object.keys(value).some((key) => !allowedTzKeys.has(key))) return null;
    const enabled = value.enabled ?? value.tzen ?? value.state;
    if (typeof enabled !== 'boolean') return null;
    if (value.nonSecureEnabled !== undefined && typeof value.nonSecureEnabled !== 'boolean') return null;
    if (value.secureEnabled !== undefined && typeof value.secureEnabled !== 'boolean') return null;
    if ((value.accessDomain !== undefined && value.accessDomain !== null && normalizeAccessDomain(value.accessDomain) === null)
      || (value.domain !== undefined && value.domain !== null && normalizeAccessDomain(value.domain) === null)) return null;
    return { enabled, object: value };
  };
  let trustZonePick = null;
  for (const key of tzPresent) {
    const parsed = normalizeTrustZone(input[key]);
    if (parsed === null) {
      return targetFailure('target/invalid-access-policy', 'trustzone-state-invalid',
        'STM32U5A5 trustZone must be a boolean or { enabled: boolean }');
    }
    if (trustZonePick === null) trustZonePick = parsed;
    else if (trustZonePick.enabled !== parsed.enabled) {
      return targetFailure('target/invalid-access-policy', 'access-policy-conflict',
        'STM32U5A5 access policy trustZone aliases conflict', { fields: tzPresent });
    }
  }
  const trustZoneEnabled = trustZonePick.enabled;
  const trustZoneObject = trustZonePick.object;
  const rawDomain = input.accessDomain ?? input.domain ?? trustZoneObject?.accessDomain ?? trustZoneObject?.domain ?? null;
  if (rawDomain === null || rawDomain === undefined) {
    return targetFailure('target/invalid-access-policy', 'access-domain-required',
      'STM32U5A5 access policy requires an explicit accessDomain');
  }
  const accessDomain = normalizeAccessDomain(rawDomain);
  if (accessDomain === null) {
    return targetFailure('target/invalid-access-policy', 'access-domain-invalid',
      `unsupported STM32U5A5 access domain ${String(rawDomain)}`, {
        supported: STM32U5A5_ACCESS_DOMAINS,
      });
  }
  const directDomain = input.accessDomain ?? input.domain ?? null;
  if (trustZoneObject !== null) {
    const nestedDomain = trustZoneObject.accessDomain ?? trustZoneObject.domain ?? null;
    if (directDomain !== null && nestedDomain !== null
      && normalizeAccessDomain(directDomain) !== normalizeAccessDomain(nestedDomain)) {
      return targetFailure('target/invalid-access-policy', 'access-policy-conflict',
        'STM32U5A5 access policy accessDomain aliases conflict');
    }
  }
  if (trustZoneEnabled && accessDomain === 'non-secure'
    && (input.nonSecureEnabled === false || trustZoneObject?.nonSecureEnabled === false)) {
    return targetFailure('target/access-denied', 'non-secure-domain-disabled',
      'STM32U5A5 non-secure access domain is disabled', { operation, accessDomain });
  }
  if (trustZoneEnabled && accessDomain === 'secure'
    && (input.secureEnabled === false || trustZoneObject?.secureEnabled === false)) {
    return targetFailure('target/access-denied', 'secure-domain-disabled',
      'STM32U5A5 secure access domain is disabled', { operation, accessDomain });
  }
  if (!trustZoneEnabled && accessDomain === 'non-secure') {
    return targetFailure('target/access-denied', 'trustzone-not-enabled',
      'STM32U5A5 TrustZone is disabled; non-secure access domain is unavailable', {
        operation,
        accessDomain,
      });
  }
  const allowedDomains = input.allowedDomains ?? input.accessDomains ?? null;
  if (allowedDomains !== null && allowedDomains !== undefined) {
    if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) {
      return targetFailure('target/invalid-access-policy', 'allowed-domains-invalid',
        'STM32U5A5 allowedDomains must be a non-empty array');
    }
    const normalizedAllowed = [];
    for (const entry of allowedDomains) {
      const domain = normalizeAccessDomain(entry);
      if (domain === null) {
        return targetFailure('target/invalid-access-policy', 'allowed-domains-invalid',
          `unsupported STM32U5A5 access domain ${String(entry)}`, { supported: STM32U5A5_ACCESS_DOMAINS });
      }
      normalizedAllowed.push(domain);
    }
    if (!normalizedAllowed.includes(accessDomain)) {
      return targetFailure('target/access-denied', 'access-domain-denied',
        `STM32U5A5 access domain ${accessDomain} is not allowed`, {
          operation,
          accessDomain,
          allowedDomains: normalizedAllowed,
        });
    }
  }
  if (input.allowRdp1Regression !== undefined && typeof input.allowRdp1Regression !== 'boolean') {
    return targetFailure('target/invalid-access-policy', 'rdp1-regression-flag-invalid',
      'STM32U5A5 allowRdp1Regression must be a boolean');
  }
  const allowRdp1Regression = input.allowRdp1Regression === true;
  if (allowRdp1Regression && operation !== 'regression') {
    return targetFailure('target/invalid-access-policy', 'rdp1-regression-operation-required',
      'STM32U5A5 allowRdp1Regression is only accepted with the explicit regression operation',
      { operation, required: 'regression' });
  }
  // 硬件阻断级别（0.5/2）先于任何操作授权判定，任何 operation 都不能绕过 fail-closed。
  if (rdpLevel === 'rdp0.5') {
    return targetFailure('target/access-denied', 'rdp0.5-blocked',
      'STM32U5A5 RDP level 0.5 is fail-closed: debug and flash access are rejected until RM capabilities are verified', {
        operation,
        rdpLevel,
      });
  }
  if (rdpLevel === 'rdp2') {
    return targetFailure('target/access-denied', 'rdp2-blocked',
      'STM32U5A5 RDP level 2 blocks debug and flash access', {
        operation,
        rdpLevel,
      });
  }
  if (operation === 'regression' && (rdpLevel !== 'rdp1' || !allowRdp1Regression)) {
    return targetFailure('target/access-denied', 'rdp1-regression-not-authorized',
      'STM32U5A5 regression operation requires RDP level 1 and explicit allowRdp1Regression:true',
      { operation, rdpLevel, allowRdp1Regression });
  }
  const writeOperation = operation === 'flash' || operation === 'write' || operation === 'erase';
  if (writeOperation && rdpLevel === 'rdp1') {
    return targetFailure('target/access-denied', 'rdp1-write-blocked',
      'STM32U5A5 RDP level 1 blocks flash writes without an explicit regression authorization', {
        operation,
        rdpLevel,
        required: 'rdp0',
      });
  }
  const level = STM32U5A5_RDP_CONFIG.levels[rdpLevel];
  const rdp1RegressionAuthorized = rdpLevel === 'rdp1' && allowRdp1Regression && operation === 'regression';
  return {
    ok: true,
    value: Object.freeze({
      operation,
      rdpLevel,
      rdpLevelNumber: level.level,
      trustZoneEnabled,
      accessDomain,
      allowRdp1Regression,
      rdp1RegressionAuthorized,
      rdp1RegressionAllowed: rdp1RegressionAuthorized,
      debugAllowed: level.debugAllowed,
      // 普通写权限只由硬件级别决定；rdp1 回归授权单独暴露，绝不伪装成普通 flash 写权限。
      flashWriteAllowed: level.flashWriteAllowed,
      writeAllowed: level.flashWriteAllowed,
      devId: STM32U5A5_DEV_ID,
      devIdHex: STM32U5A5_DEV_ID_HEX,
    }),
  };
}

function stablePolicyString(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stablePolicyString(entry)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stablePolicyString(value[key])}`).join(',')}}`;
}

/**
 * 解析 accessPolicy / securityPolicy 两个策略别名：
 * - 同时提供且内容矛盾时 fail-closed 拒绝（不按 `??` 静默取第一个）；
 * - 均未提供返回 policy:null；
 * - 非对象值返回 invalid_argument。
 */
export function resolveStm32U5AccessPolicyAliases({ accessPolicy = undefined, securityPolicy = undefined } = {}) {
  const hasAccess = accessPolicy !== undefined && accessPolicy !== null;
  const hasSecurity = securityPolicy !== undefined && securityPolicy !== null;
  if (hasAccess && !isPlainObject(accessPolicy)) {
    return targetFailure('invalid_argument', 'access-policy-invalid',
      'accessPolicy 必须是对象', { argument: 'accessPolicy' });
  }
  if (hasSecurity && !isPlainObject(securityPolicy)) {
    return targetFailure('invalid_argument', 'access-policy-invalid',
      'securityPolicy 必须是对象', { argument: 'securityPolicy' });
  }
  if (!hasAccess && !hasSecurity) return { ok: true, policy: null, provided: false };
  if (hasAccess && hasSecurity && stablePolicyString(accessPolicy) !== stablePolicyString(securityPolicy)) {
    return targetFailure('invalid_argument', 'access-policy-conflict',
      'accessPolicy 与 securityPolicy 同时提供但内容矛盾，拒绝继续');
  }
  return { ok: true, policy: hasAccess ? accessPolicy : securityPolicy, provided: true };
}

export function stm32u5a5AccessProblem(input = {}) {
  const result = validateStm32U5A5AccessPolicy(input);
  return result.ok === true ? null : result;
}

export function validateStm32U5A5Security(input = {}) {
  return validateStm32U5A5AccessPolicy(input);
}

export function assertStm32U5A5AccessPolicy(input = {}) {
  const result = validateStm32U5A5AccessPolicy(input);
  if (result.ok === true) return result.value;
  throw profileError(result.error.code, result.error.reason, result.error.message, result.error.details ?? {});
}

function parseFlashNumber(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^0x[0-9a-f]{1,16}$/i.test(text)) {
    const parsed = Number.parseInt(text.slice(2), 16);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  if (/^[0-9]+$/.test(text)) {
    const parsed = Number.parseInt(text, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function normalizeFlashBankSelector(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value < STM32U5A5_FLASH_BANKS.length ? value : undefined;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    const named = /^bank([0-9]+)$/i.exec(text);
    if (named !== null) {
      const number = Number.parseInt(named[1], 10);
      return number >= 1 && number <= STM32U5A5_FLASH_BANKS.length ? number - 1 : undefined;
    }
    if (!/^[0-9]+$/.test(text)) return undefined;
    const index = Number.parseInt(text, 10);
    return index >= 0 && index < STM32U5A5_FLASH_BANKS.length ? index : undefined;
  }
  if (isPlainObject(value)) {
    const selectors = [];
    for (const key of ['index', 'bank', 'id', 'name']) {
      if (value[key] === undefined || value[key] === null) continue;
      const normalized = normalizeFlashBankSelector(value[key]);
      if (normalized === undefined) return undefined;
      if (normalized !== null) selectors.push({ key, value: normalized });
    }
    if (selectors.length === 0) return undefined;
    const first = selectors[0].value;
    if (selectors.some((entry) => entry.value !== first)) return undefined;
    return first;
  }
  return undefined;
}

/**
 * STM32U5A5 双 Bank / 8 KiB 页布局校验（纯函数）。
 *
 * 默认拒绝跨 Bank 区段、Bank 选择不符、页大小不符与未按页对齐的擦除/计划；
 * 写入可按 `requirePageAlignment: false` 放宽对齐但仍强制 Bank 内边界。
 */
export function validateStm32U5A5FlashRange(input = {}) {
  if (!isPlainObject(input)) {
    return targetFailure('target/invalid-flash-range', 'flash-range-invalid',
      'STM32U5A5 flash range must be an object');
  }
  const offset = parseFlashNumber(input.offset ?? input.start);
  const size = parseFlashNumber(input.size ?? input.length);
  if (offset === null || size === null || size <= 0) {
    return targetFailure('target/invalid-flash-range', 'flash-range-invalid',
      'STM32U5A5 flash range requires non-negative offset and positive size', {
        offset: input.offset ?? input.start ?? null,
        size: input.size ?? input.length ?? null,
      });
  }
  const end = offset + size;
  const flashEnd = STM32U5A5_FLASH_BASE + STM32U5A5_FLASH_SIZE;
  if (!Number.isSafeInteger(end) || offset < STM32U5A5_FLASH_BASE || end > flashEnd) {
    return targetFailure('target/invalid-flash-range', 'flash-range-outside-flash',
      `STM32U5A5 flash range 0x${offset.toString(16)}+0x${size.toString(16)} is outside 0x${STM32U5A5_FLASH_BASE.toString(16)}..0x${flashEnd.toString(16)}`, {
        offset: `0x${offset.toString(16)}`,
        size: `0x${size.toString(16)}`,
        range: {
          start: `0x${STM32U5A5_FLASH_BASE.toString(16)}`,
          end: `0x${flashEnd.toString(16)}`,
        },
      });
  }
  const selectedBank = normalizeFlashBankSelector(input.bank ?? input.bankIndex ?? null);
  if (selectedBank === undefined) {
    return targetFailure('target/invalid-flash-range', 'bank-invalid',
      `STM32U5A5 flash bank must be 0..${STM32U5A5_FLASH_BANKS.length - 1} or bank1/bank2`, {
        bank: input.bank ?? input.bankIndex ?? null,
      });
  }
  const containing = STM32U5A5_FLASH_BANKS.find((bank) => offset >= bank.start && offset < bank.end) ?? null;
  if (containing === null) {
    return targetFailure('target/invalid-flash-range', 'flash-range-outside-bank',
      'STM32U5A5 flash range does not start inside a known bank', {
        offset: `0x${offset.toString(16)}`,
      });
  }
  if (end > containing.end) {
    return targetFailure('target/invalid-flash-range', 'bank-boundary-crossed',
      `STM32U5A5 flash range crosses ${containing.name} boundary; split per bank explicitly`, {
        offset: `0x${offset.toString(16)}`,
        size: `0x${size.toString(16)}`,
        bank: containing.index,
        bankEnd: `0x${containing.end.toString(16)}`,
      });
  }
  if (selectedBank !== null && selectedBank !== containing.index) {
    return targetFailure('target/invalid-flash-range', 'bank-mismatch',
      `STM32U5A5 flash range lies in bank ${containing.index + 1}, not requested bank ${selectedBank + 1}`, {
        offset: `0x${offset.toString(16)}`,
        expectedBank: selectedBank,
        actualBank: containing.index,
      });
  }
  let pageSize = containing.pageSize;
  if (input.pageSize !== undefined && input.pageSize !== null) {
    const providedPageSize = parseFlashNumber(input.pageSize);
    if (providedPageSize === null || providedPageSize !== STM32U5A5_FLASH_PAGE_SIZE) {
      return targetFailure('target/invalid-flash-range', 'page-size-mismatch',
        `STM32U5A5 flash page size must be 0x${STM32U5A5_FLASH_PAGE_SIZE.toString(16)} (${STM32U5A5_FLASH_PAGE_SIZE} bytes)`, {
          expectedPageSize: `0x${STM32U5A5_FLASH_PAGE_SIZE.toString(16)}`,
          expectedPageSizeBytes: STM32U5A5_FLASH_PAGE_SIZE,
          actualPageSize: input.pageSize,
        });
    }
    pageSize = providedPageSize;
  }
  const requirePageAlignment = input.requirePageAlignment ?? (input.mode === 'flash' || input.mode === 'write' ? false : true);
  if (requirePageAlignment && (offset % pageSize !== 0 || size % pageSize !== 0 || end % pageSize !== 0)) {
    return targetFailure('target/invalid-flash-range', 'page-alignment-invalid',
      `STM32U5A5 offset/size must be aligned to ${pageSize}-byte pages`, {
        offset: `0x${offset.toString(16)}`,
        size: `0x${size.toString(16)}`,
        pageSize,
        bank: containing.index,
      });
  }
  const relativeOffset = offset - containing.start;
  const value = Object.freeze({
    offset,
    offsetHex: `0x${offset.toString(16)}`,
    size,
    sizeHex: `0x${size.toString(16)}`,
    end,
    endHex: `0x${end.toString(16)}`,
    bank: containing.index,
    bankIndex: containing.index,
    bankName: containing.name,
    pageSize,
    pageSizeHex: `0x${pageSize.toString(16)}`,
    pageCount: size % pageSize === 0 ? size / pageSize : Math.ceil(size / pageSize),
    firstPage: Math.floor(relativeOffset / pageSize),
    lastPage: Math.floor((end - 1 - containing.start) / pageSize),
    pageAligned: offset % pageSize === 0 && size % pageSize === 0,
    crossedBankBoundary: false,
  });
  return { ok: true, value };
}

export function stm32u5a5FlashRangeProblem(input = {}) {
  const result = validateStm32U5A5FlashRange(input);
  return result.ok === true ? null : result;
}

export function normalizeStm32U5A5FlashPlan(input = {}) {
  return validateStm32U5A5FlashRange(input);
}

export const validateStm32U5FlashRange = validateStm32U5A5FlashRange;
export const validateStm32U5AccessPolicy = validateStm32U5A5AccessPolicy;

export function assertStm32U5A5FlashRange(input = {}) {
  const result = validateStm32U5A5FlashRange(input);
  if (result.ok === true) return result.value;
  throw profileError(result.error.code, result.error.reason, result.error.message, result.error.details ?? {});
}

/* ─────────────────────────── profile 校验 ─────────────────────────── */

function validateMemoryRegions(regions) {
  if (!Array.isArray(regions) || regions.length === 0) {
    return 'target profile memoryRegions must be a non-empty array';
  }
  for (const region of regions) {
    if (!isPlainObject(region)
      || !Number.isInteger(region.start) || !Number.isInteger(region.end)
      || region.start < 0 || region.end <= region.start) {
      return 'each memory region must be { start, end, label } with 0 <= start < end';
    }
    if (typeof region.label !== 'string' || region.label.trim() === '') {
      return 'each memory region requires a non-empty label';
    }
  }
  return null;
}

function validateRegisterSchema(schema) {
  if (!isPlainObject(schema)) return 'target profile registerSchema must be an object';
  if (!Array.isArray(schema.names) || schema.names.length === 0
    || schema.names.some((name) => textOf(name) === null)
    || new Set(schema.names).size !== schema.names.length) {
    return 'registerSchema.names must be a non-empty array of unique strings';
  }
  if (!Array.isArray(schema.faultRegisters) || schema.faultRegisters.length === 0
    || schema.faultRegisters.some((name) => textOf(name) === null)) {
    return 'registerSchema.faultRegisters must be a non-empty array of strings';
  }
  if (typeof schema.hasSideEffect !== 'function') {
    return 'registerSchema.hasSideEffect must be a function';
  }
  return null;
}

function validateChipIdentitySpec(spec) {
  if (!isPlainObject(spec)) {
    return { reason: 'invalid-chip-identity', message: 'debugBackend.chipIdentity must be an object' };
  }
  if (hexWordOf(spec.register) === null) {
    return { reason: 'invalid-chip-identity', message: 'debugBackend.chipIdentity.register must be a 0x-prefixed 32-bit hex value' };
  }
  if (spec.mask !== undefined && hexWordOf(spec.mask) === null) {
    return { reason: 'invalid-chip-identity', message: 'debugBackend.chipIdentity.mask must be a 0x-prefixed hex value' };
  }
  if (!isPlainObject(spec.ids) || Object.keys(spec.ids).length === 0) {
    return { reason: 'invalid-chip-identity', message: 'debugBackend.chipIdentity.ids must be a non-empty map' };
  }
  for (const [id, chip] of Object.entries(spec.ids)) {
    if (hexWordOf(id) === null || textOf(chip) === null) {
      return { reason: 'invalid-chip-identity', message: `debugBackend.chipIdentity.ids entry ${id} is invalid` };
    }
  }
  return null;
}

function validateDebugBackendConfig(backend, profileRef) {
  if (!isPlainObject(backend)) {
    return { reason: 'invalid-debug-backend', message: 'target profile debugBackend must be an object' };
  }
  for (const field of ['backend', 'profile', 'transport', 'targetChip', 'targetName']) {
    if (textOf(backend[field]) === null) {
      return { reason: 'invalid-debug-backend', message: `target profile debugBackend.${field} must be a non-empty string` };
    }
  }
  if (!['esp32-jtag', 'swd'].includes(backend.profile)) {
    return { reason: 'invalid-debug-backend', message: `unsupported OpenOCD profile ${String(backend.profile)}` };
  }
  if (backend.backend !== 'openocd') {
    return { reason: 'invalid-debug-backend', message: 'target profile debugBackend.backend must be openocd' };
  }
  if (backend.profile === 'esp32-jtag') {
    if (textOf(backend.boardConfig) === null) {
      return { reason: 'invalid-debug-backend', message: 'esp32-jtag target profile requires debugBackend.boardConfig' };
    }
  } else {
    if (textOf(backend.targetConfig) === null) {
      return { reason: 'invalid-debug-backend', message: 'swd target profile requires debugBackend.targetConfig' };
    }
  }
  if (backend.interfaceConfig !== undefined && textOf(backend.interfaceConfig) === null) {
    return { reason: 'invalid-debug-backend', message: 'debugBackend.interfaceConfig must be a non-empty string when present' };
  }
  if (backend.chipIdentity !== undefined) {
    const problem = validateChipIdentitySpec(backend.chipIdentity);
    if (problem !== null) return problem;
  }
  if (backend.probeProfileRefs !== undefined) {
    if (!Array.isArray(backend.probeProfileRefs) || backend.probeProfileRefs.length === 0
      || backend.probeProfileRefs.some((ref) => textOf(ref) === null)
      || new Set(backend.probeProfileRefs).size !== backend.probeProfileRefs.length) {
      return { reason: 'invalid-debug-backend', message: 'debugBackend.probeProfileRefs must be a non-empty array of unique strings' };
    }
  }
  if (backend.requiredProbeCapabilities !== undefined) {
    if (!isPlainObject(backend.requiredProbeCapabilities)
      || Object.values(backend.requiredProbeCapabilities).some((value) => typeof value !== 'boolean')) {
      return { reason: 'invalid-debug-backend', message: 'debugBackend.requiredProbeCapabilities must map names to booleans' };
    }
  }
  if (profileRef === TARGET_PROFILE_STM32U5A5) {
    if (backend.profile !== 'swd' || backend.transport !== 'swd') {
      return { reason: 'invalid-debug-backend', message: 'stm32u5a5 requires an SWD OpenOCD binding' };
    }
    if (backend.targetChip !== TARGET_PROFILE_STM32U5A5 || backend.targetConfig !== 'target/stm32u5x.cfg') {
      return { reason: 'invalid-debug-backend', message: 'stm32u5a5 requires targetChip stm32u5a5 and target/stm32u5x.cfg' };
    }
  }
  return null;
}

function validateFlashConfig(flash) {
  if (!isPlainObject(flash)) {
    return { reason: 'invalid-flash-config', message: 'target profile flash must be an object' };
  }
  if (!Array.isArray(flash.banks) || flash.banks.length === 0) {
    return { reason: 'invalid-flash-config', message: 'target profile flash.banks must be a non-empty array' };
  }
  if (!Number.isInteger(flash.base) || !Number.isInteger(flash.size) || flash.size <= 0) {
    return { reason: 'invalid-flash-config', message: 'target profile flash.base/size must be integers' };
  }
  if (!Number.isInteger(flash.pageSize) || flash.pageSize <= 0 || (flash.pageSize & (flash.pageSize - 1)) !== 0) {
    return { reason: 'invalid-flash-config', message: 'target profile flash.pageSize must be a positive power of two' };
  }
  if (flash.bankCount !== undefined && (!Number.isInteger(flash.bankCount) || flash.bankCount !== flash.banks.length)) {
    return { reason: 'invalid-flash-config', message: 'target profile flash.bankCount must match flash.banks length' };
  }
  if (flash.dualBank !== undefined && flash.dualBank !== (flash.banks.length > 1)) {
    return { reason: 'invalid-flash-config', message: 'target profile flash.dualBank must agree with bank count' };
  }
  let expectedStart = flash.base;
  for (let position = 0; position < flash.banks.length; position += 1) {
    const bank = flash.banks[position];
    if (!isPlainObject(bank)
      || !Number.isInteger(bank.index) || bank.index !== position
      || !Number.isInteger(bank.start) || !Number.isInteger(bank.end)
      || bank.start !== expectedStart || bank.end <= bank.start
      || !Number.isInteger(bank.pageSize) || bank.pageSize !== flash.pageSize
      || !Number.isInteger(bank.pageCount) || bank.pageCount * bank.pageSize !== bank.end - bank.start) {
      return { reason: 'invalid-flash-config', message: 'target profile flash bank layout is invalid or non-contiguous (index/start/page order must be consistent)' };
    }
    if (bank.size !== undefined && (!Number.isInteger(bank.size) || bank.size !== bank.end - bank.start)) {
      return { reason: 'invalid-flash-config', message: 'target profile flash bank.size must equal end-start' };
    }
    for (const key of ['id', 'name']) {
      if (bank[key] !== undefined) {
        if (typeof bank[key] !== 'string' || bank[key] !== `bank${position + 1}`) {
          return { reason: 'invalid-flash-config', message: `target profile flash bank ${position} ${key} must be bank${position + 1}` };
        }
      }
    }
    expectedStart = bank.end;
  }
  if (expectedStart !== flash.base + flash.size) {
    return { reason: 'invalid-flash-config', message: 'target profile flash banks must cover flash.base..base+size' };
  }
  return null;
}

function validateSecurityConfig(security) {
  if (!isPlainObject(security)) {
    return { reason: 'invalid-security-config', message: 'target profile security must be an object' };
  }
  const trustZone = security.trustZone ?? security.trustzone;
  if (trustZone !== undefined) {
    if (!isPlainObject(trustZone)) {
      return { reason: 'invalid-security-config', message: 'target profile security.trustZone must be an object' };
    }
    if (trustZone.supported !== undefined && typeof trustZone.supported !== 'boolean') {
      return { reason: 'invalid-security-config', message: 'security.trustZone.supported must be a boolean' };
    }
    if (trustZone.accessDomains !== undefined) {
      if (!Array.isArray(trustZone.accessDomains) || trustZone.accessDomains.length === 0
        || trustZone.accessDomains.some((domain) => normalizeAccessDomain(domain) === null)
        || new Set(trustZone.accessDomains.map((domain) => normalizeAccessDomain(domain))).size !== trustZone.accessDomains.length) {
        return { reason: 'invalid-security-config', message: 'security.trustZone.accessDomains is invalid' };
      }
      if (trustZone.defaultAccessDomain !== undefined
        && !trustZone.accessDomains.map((domain) => normalizeAccessDomain(domain)).includes(normalizeAccessDomain(trustZone.defaultAccessDomain))) {
        return { reason: 'invalid-security-config', message: 'security.trustZone.defaultAccessDomain must be one of accessDomains' };
      }
    }
    for (const key of ['secureAccessPort', 'nonSecureAccessPort']) {
      if (trustZone[key] !== undefined && (!Number.isInteger(trustZone[key]) || trustZone[key] < 0 || trustZone[key] > 255)) {
        return { reason: 'invalid-security-config', message: `security.trustZone.${key} must be an access port number 0..255` };
      }
    }
    if (trustZone.secureAccessPort !== undefined && trustZone.nonSecureAccessPort !== undefined
      && trustZone.secureAccessPort === trustZone.nonSecureAccessPort) {
      return { reason: 'invalid-security-config', message: 'security.trustZone secure and non-secure access ports must be distinct' };
    }
    if (trustZone.tzenOptionBit !== undefined && (!Number.isInteger(trustZone.tzenOptionBit) || trustZone.tzenOptionBit < 0 || trustZone.tzenOptionBit > 31)) {
      return { reason: 'invalid-security-config', message: 'security.trustZone.tzenOptionBit must be 0..31' };
    }
  }
  const accessDomain = security.accessDomain;
  if (accessDomain !== undefined) {
    if (!isPlainObject(accessDomain)
      || !Array.isArray(accessDomain.supportedDomains) || accessDomain.supportedDomains.length === 0
      || accessDomain.supportedDomains.some((domain) => normalizeAccessDomain(domain) === null)
      || normalizeAccessDomain(accessDomain.defaultDomain) === null
      || !accessDomain.supportedDomains.map((domain) => normalizeAccessDomain(domain)).includes(normalizeAccessDomain(accessDomain.defaultDomain))) {
      return { reason: 'invalid-security-config', message: 'security.accessDomain must describe supportedDomains and a matching defaultDomain' };
    }
    if (accessDomain.secureAccessPort !== undefined && accessDomain.nonSecureAccessPort !== undefined
      && accessDomain.secureAccessPort === accessDomain.nonSecureAccessPort) {
      return { reason: 'invalid-security-config', message: 'security.accessDomain secure and non-secure access ports must be distinct' };
    }
  }
  const rdp = security.rdp;
  if (rdp !== undefined) {
    if (!isPlainObject(rdp) || !isPlainObject(rdp.levels)) {
      return { reason: 'invalid-security-config', message: 'target profile security.rdp must describe levels' };
    }
    if (rdp.supported !== undefined && rdp.supported !== true) {
      return { reason: 'invalid-security-config', message: 'security.rdp.supported must be true when levels are described' };
    }
    if (rdp.register !== undefined && hexWordOf(rdp.register) !== STM32U5A5_FLASH_OPTR_REGISTER) {
      return { reason: 'invalid-security-config', message: `security.rdp.register must be ${STM32U5A5_FLASH_OPTR_REGISTER}` };
    }
    if (Object.keys(rdp.levels).some((key) => !STM32U5A5_RDP_LEVELS.includes(key))) {
      return { reason: 'invalid-security-config', message: 'security.rdp.levels contains unsupported level names' };
    }
    for (const level of STM32U5A5_RDP_LEVELS) {
      const actual = rdp.levels[level];
      const expected = STM32U5A5_RDP_CONFIG.levels[level];
      if (!isPlainObject(actual)
        || actual.level !== expected.level
        || typeof actual.debugAllowed !== 'boolean' || actual.debugAllowed !== expected.debugAllowed
        || typeof actual.flashWriteAllowed !== 'boolean' || actual.flashWriteAllowed !== expected.flashWriteAllowed) {
        return { reason: 'invalid-security-config', message: `security.rdp.levels.${level} must match STM32U5 RM mapping (level/debugAllowed/flashWriteAllowed)` };
      }
    }
  }
  return null;
}

function validateTargetProfile(profile) {
  if (!isPlainObject(profile)) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-profile', message: 'target profile must be an object' };
  }
  const profileRef = textOf(profile.profileRef);
  if (profileRef === null) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-profile', message: 'target profile requires profileRef' };
  }
  if (typeof profile.arch !== 'string' || !TARGET_ARCH_VALUES.includes(profile.arch)) {
    return {
      ok: false,
      code: 'target/unsupported-architecture',
      reason: 'unsupported-architecture',
      message: `unsupported target architecture ${String(profile.arch)}; supported: ${TARGET_ARCH_VALUES.join(', ')}`,
      details: { profileRef, arch: profile.arch ?? null, supported: [...TARGET_ARCH_VALUES] },
    };
  }
  if (profile.baseProfileRef !== undefined && profile.baseProfileRef !== null && textOf(profile.baseProfileRef) === null) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-base-profile', message: 'target profile baseProfileRef must be a non-empty string or null', details: { profileRef } };
  }
  if (!isPlainObject(profile.chip)
    || textOf(profile.chip.name) === null
    || textOf(profile.chip.deviceIdPrefix) === null
    || !(profile.chip.deviceRefPattern instanceof RegExp)
    || !Array.isArray(profile.chip.taskSymbolNames)
    || profile.chip.taskSymbolNames.length === 0
    || profile.chip.taskSymbolNames.some((name) => textOf(name) === null)) {
    return {
      ok: false,
      code: 'target/invalid-profile',
      reason: 'invalid-chip-description',
      message: 'target profile requires a chip description with name, deviceIdPrefix, deviceRefPattern and taskSymbolNames',
      details: { profileRef },
    };
  }
  if (profile.chip.deviceRefIdKind !== undefined && !['mac', 'serial'].includes(profile.chip.deviceRefIdKind)) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-description', message: 'chip.deviceRefIdKind must be mac or serial', details: { profileRef } };
  }
  if (profile.chip.serialPattern !== undefined && !(profile.chip.serialPattern instanceof RegExp)) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-description', message: 'chip.serialPattern must be a RegExp when present', details: { profileRef } };
  }
  if (profile.chip.deviceRefIdKind === 'mac') {
    if (profile.chip.deviceIdPrefix !== profileRef) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-description', message: 'chip.deviceIdPrefix must match profileRef for mac deviceRefs', details: { profileRef } };
    }
    const expectedMacPattern = new RegExp(`^${profileRef}:([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})$`, 'i');
    if (profile.chip.deviceRefPattern.source !== expectedMacPattern.source || profile.chip.deviceRefPattern.flags.replace('i', '') !== '') {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-description', message: 'chip.deviceRefPattern must match full MAC deviceRefs', details: { profileRef } };
    }
  }
  if (profile.chip.deviceRefIdKind === 'serial') {
    if (profile.chip.deviceIdPrefix !== profileRef) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-description', message: 'chip.deviceIdPrefix must match profileRef for serial deviceRefs', details: { profileRef } };
    }
    if (profileRef === TARGET_PROFILE_STM32U5A5) {
      const uidSample = '0123456789ABCDEF01234567';
      const expectedRefPattern = new RegExp(`^${TARGET_PROFILE_STM32U5A5}:([0-9A-Fa-f]{24})$`, 'i');
      if (profile.chip.deviceRefPattern.source !== expectedRefPattern.source
        || profile.chip.deviceRefPattern.flags.replace('i', '') !== ''
        || !/^[0-9A-Fa-f]{24}$/.test(uidSample)
        || !(profile.chip.serialPattern instanceof RegExp)
        || !profile.chip.serialPattern.test(uidSample)
        || profile.chip.serialPattern.test('SERIAL')
        || profile.chip.serialPattern.test('123456')
        || profile.chip.serialPattern.test('stm32u5a5:0123456789ABCDEF01234567')) {
        return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-description', message: 'stm32u5a5 chip.deviceRefPattern/serialPattern must require a 24-hex-digit 96-bit UID', details: { profileRef } };
      }
    } else if (!SERIAL_PATTERN.test(`${profileRef}:SERIAL` .slice(profileRef.length + 1))
      || profile.chip.serialPattern instanceof RegExp
        && !profile.chip.serialPattern.test('SERIAL')) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-description', message: 'chip.serialPattern must accept canonical restricted serial identifiers', details: { profileRef } };
    }
  }
  if (profileRef === TARGET_PROFILE_STM32U5A5) {
    if (profile.arch !== TARGET_ARCH_ARM_CORTEX_M) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-base-architecture', message: 'stm32u5a5 must declare arch arm-cortex-m', details: { profileRef } };
    }
    const devId = hexWordNumber(profile.chip.dbgmcuDevId ?? profile.chip.deviceId);
    if (devId !== STM32U5A5_DEV_ID) {
      return {
        ok: false,
        code: 'target/device-id-mismatch',
        reason: 'stm32u5a5-device-id-mismatch',
        message: `stm32u5a5 profile requires DBGMCU DEV_ID ${STM32U5A5_DEV_ID_HEX}`,
        details: { profileRef, expectedDevId: STM32U5A5_DEV_ID_HEX, actual: profile.chip.dbgmcuDevId ?? profile.chip.deviceId ?? null },
      };
    }
    if (profile.chip.model !== STM32U5A5_CHIP_NAME || profile.chip.displayName !== STM32U5A5_CHIP_NAME) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-model', message: 'stm32u5a5 profile requires chip model and displayName STM32U5A5', details: { profileRef } };
    }
    if (profile.chip.deviceRefIdKind !== 'serial') {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-description', message: 'stm32u5a5 deviceRefs must use serial/UID identity kind', details: { profileRef } };
    }
    if (profile.baseProfileRef !== TARGET_PROFILE_ARM_CORTEX_M) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-base-profile', message: 'stm32u5a5 profile must declare baseProfileRef arm-cortex-m', details: { profileRef } };
    }
  }
  if (profileRef === TARGET_PROFILE_ARM_CORTEX_M && profile.arch !== TARGET_ARCH_ARM_CORTEX_M) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-base-architecture', message: 'arm-cortex-m profile must declare arch arm-cortex-m', details: { profileRef } };
  }
  const memoryProblem = validateMemoryRegions(profile.memoryRegions);
  if (memoryProblem !== null) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-memory-regions', message: memoryProblem, details: { profileRef } };
  }
  const registerProblem = validateRegisterSchema(profile.registerSchema);
  if (registerProblem !== null) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-register-schema', message: registerProblem, details: { profileRef } };
  }
  if (typeof profile.identityVerifier !== 'function') {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-identity-verifier', message: 'target profile identityVerifier must be a function', details: { profileRef } };
  }
  if (profile.debugBackend !== undefined) {
    const backendProblem = validateDebugBackendConfig(profile.debugBackend, profileRef);
    if (backendProblem !== null) {
      return { ok: false, code: 'target/invalid-profile', reason: backendProblem.reason, message: backendProblem.message, details: { profileRef } };
    }
  }
  if (profile.flash !== undefined) {
    const flashProblem = validateFlashConfig(profile.flash);
    if (flashProblem !== null) {
      return { ok: false, code: 'target/invalid-profile', reason: flashProblem.reason, message: flashProblem.message, details: { profileRef } };
    }
  }
  if (profile.security !== undefined) {
    const securityProblem = validateSecurityConfig(profile.security);
    if (securityProblem !== null) {
      return { ok: false, code: 'target/invalid-profile', reason: securityProblem.reason, message: securityProblem.message, details: { profileRef } };
    }
  }
  if (profileRef === TARGET_PROFILE_STM32U5A5) {
    if (profile.flash === undefined || profile.security === undefined) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-profile', message: 'stm32u5a5 profile requires flash and security configuration', details: { profileRef } };
    }
    if (profile.flash.base !== STM32U5A5_FLASH_BASE
      || profile.flash.size !== STM32U5A5_FLASH_SIZE
      || profile.flash.pageSize !== STM32U5A5_FLASH_PAGE_SIZE
      || profile.flash.banks.length !== STM32U5A5_FLASH_BANKS.length) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-flash-config', message: 'stm32u5a5 profile must declare 4 MiB dual-bank flash with 2 MiB banks, 8 KiB pages and 256 pages per bank', details: { profileRef } };
    }
    for (const bank of profile.flash.banks) {
      if (bank.size !== STM32U5A5_FLASH_BANK_SIZE || bank.pageCount !== STM32U5A5_FLASH_BANK_SIZE / STM32U5A5_FLASH_PAGE_SIZE || bank.pageSize !== STM32U5A5_FLASH_PAGE_SIZE) {
        return { ok: false, code: 'target/invalid-profile', reason: 'invalid-flash-config', message: 'stm32u5a5 profile banks must each be 2 MiB with 256 8 KiB pages', details: { profileRef, bank: bank.index } };
      }
    }
    const security = profile.security;
    if (!isPlainObject(security.trustZone) || !Array.isArray(security.trustZone.accessDomains)
      || security.trustZone.accessDomains.length !== 2
      || !security.trustZone.accessDomains.includes('secure')
      || !security.trustZone.accessDomains.includes('non-secure')
      || !Number.isInteger(security.trustZone.tzenOptionBit) || security.trustZone.tzenOptionBit !== 31) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-security-config', message: 'stm32u5a5 security.trustZone must declare secure/non-secure domains and TZEN bit 31', details: { profileRef } };
    }
    for (const levelName of STM32U5A5_RDP_LEVELS) {
      const expectedLevel = STM32U5A5_RDP_CONFIG.levels[levelName];
      const actualLevel = security.rdp?.levels?.[levelName];
      if (!isPlainObject(actualLevel)
        || actualLevel.level !== expectedLevel.level
        || actualLevel.debugAllowed !== expectedLevel.debugAllowed
        || actualLevel.flashWriteAllowed !== expectedLevel.flashWriteAllowed) {
        return { ok: false, code: 'target/invalid-profile', reason: 'invalid-security-config', message: `stm32u5a5 security.rdp.levels.${levelName} is inconsistent with STM32U5 access rules`, details: { profileRef, level: levelName } };
      }
    }
    const identity = profile.debugBackend?.chipIdentity;
    if (!isPlainObject(identity)
      || identity.ids?.[STM32U5A5_DEV_ID_HEX] !== TARGET_PROFILE_STM32U5A5
      || hexWordOf(identity.register) !== STM32U5A5_DBGMCU_REGISTER
      || identity.mask !== undefined && hexWordNumber(identity.mask) !== 0xfff
      || Object.keys(identity.ids).length !== 1) {
      return { ok: false, code: 'target/invalid-profile', reason: 'invalid-chip-identity', message: 'stm32u5a5 debugBackend must map DBGMCU DEV_ID 0x481 at 0xe0044000 with mask 0xfff to stm32u5a5', details: { profileRef } };
    }
  }
  return { ok: true, profileRef };
}

export class TargetProfileRegistry {
  #profiles = new Map();

  constructor(initialProfiles = []) {
    if (!Array.isArray(initialProfiles)) throw new TypeError('initialProfiles must be an array');
    for (const profile of initialProfiles) this.register(profile);
  }

  register(profile) {
    const checked = validateTargetProfile(profile);
    if (!checked.ok) {
      throw profileError(checked.code, checked.reason, checked.message, checked.details ?? {});
    }
    if (this.#profiles.has(checked.profileRef)) {
      throw profileError('target/duplicate-profile', 'duplicate-profile',
        `target profile already registered: ${checked.profileRef}`, { profileRef: checked.profileRef });
    }
    this.#profiles.set(checked.profileRef, profile);
    return profile;
  }

  get(profileRef) {
    if (typeof profileRef !== 'string') return null;
    return this.#profiles.get(profileRef.trim()) ?? null;
  }

  resolve(selector) {
    const profileRef = typeof selector === 'string'
      ? selector
      : (isPlainObject(selector) ? selector.profileRef : null);
    const ref = textOf(profileRef);
    if (ref === null) {
      return targetFailure('target/unsupported-profile', 'unknown-profile',
        'profileRef is required to resolve a target profile');
    }
    const profile = this.#profiles.get(ref);
    if (profile === undefined) {
      return targetFailure('target/unsupported-profile', 'unknown-profile',
        `unsupported target profile ${ref}`, { profileRef: ref, supported: [...this.#profiles.keys()] });
    }
    return { ok: true, profile };
  }
}

export function createDefaultTargetProfileRegistry() {
  return new TargetProfileRegistry([
    ARM_CORTEX_M_TARGET_PROFILE,
    ESP32S3_TARGET_PROFILE,
    STM32U5A5_TARGET_PROFILE,
  ]);
}
