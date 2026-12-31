/**
 * 目标配置注册表（L1，纯描述/校验，不创建进程、不连接探针）。
 *
 * 只注册当前真实使用的 ESP32-S3 profile。目标描述刻意区分：
 * - 架构描述（architecture / arch）：xtensa 通用事实（字节序、核心名等）；
 * - 芯片描述（chip）：esp32s3 的 profileRef、deviceRef 形状、VID/PID 边界；
 * - 内存读区 / 寄存器 schema / fault 解码器：与既有 debug-tools-contract 的冻结行为
 *   完全一致（同一份 DEBUG_READ_RANGES / DEBUG_REGISTER_NAMES / fault 寄存器名）；
 * - identityVerifier：纯内存只读校验 deviceRef / 探针 MAC，不启动进程、不枚举设备。
 *
 * 未注册的架构/profile 一律结构化拒绝，不预造其它芯片或后端。
 */

import { failure } from './operation-result.js';
import {
  DEBUG_READ_RANGES,
  DEBUG_REGISTER_NAMES,
  registerNameHasSideEffect,
} from './debug-tools-contract.js';

export const TARGET_PROFILE_ESP32S3 = 'esp32s3';
export const TARGET_ARCH_VALUES = Object.freeze(['xtensa', 'arm-cortex-m', 'riscv']);
export const TARGET_PROFILE_IDS = Object.freeze([TARGET_PROFILE_ESP32S3]);
export const TARGET_DEVICE_MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;

export const ESP32S3_FAULT_REGISTER_NAMES = Object.freeze(['epc1', 'exccause', 'excvaddr']);
export const ESP32S3_TASK_SYMBOL_NAMES = Object.freeze(['pxCurrentTCBs', 'pxCurrentTCB']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const upperOf = (value) => {
  const text = textOf(value);
  return text === null ? null : text.toUpperCase();
};
const MAC_IN_TEXT = /([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})/;

const MEMORY_REGIONS = Object.freeze(DEBUG_READ_RANGES.map((range) => Object.freeze({
  start: range.start,
  end: range.end,
  label: range.label,
})));

const REGISTER_SCHEMA = Object.freeze({
  names: Object.freeze([...DEBUG_REGISTER_NAMES]),
  faultRegisters: ESP32S3_FAULT_REGISTER_NAMES,
  readOnly: true,
  hasSideEffect: registerNameHasSideEffect,
});

function parseMaybeHex(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value >>> 0;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^(?:0x[0-9a-fA-F]+|[0-9]+)$/.test(text)) return null;
  const parsed = Number.parseInt(text, 16);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed >>> 0 : null;
}

/**
 * ESP32-S3 fault 解码：只读取 `epc1`/`exccause`/`excvaddr`，不猜未知寄存器。
 * 可调用，也提供 `.decode()` 与 `.registerNames` 供契约调用方使用。
 */
export function decodeEsp32S3Fault(input = {}) {
  const source = isPlainObject(input) && isPlainObject(input.registers)
    ? input.registers
    : (isPlainObject(input) ? input : {});
  const pick = (name) => {
    if (!Object.hasOwn(source, name)) return null;
    const value = source[name];
    if (value === undefined || value === null) return null;
    return typeof value === 'string' || typeof value === 'number' ? value : null;
  };
  const registers = Object.freeze({
    epc1: pick('epc1'),
    exccause: pick('exccause'),
    excvaddr: pick('excvaddr'),
  });
  const cause = parseMaybeHex(registers.exccause);
  const epc = parseMaybeHex(registers.epc1);
  const vaddr = parseMaybeHex(registers.excvaddr);
  const missing = ESP32S3_FAULT_REGISTER_NAMES.filter((name) => registers[name] === null);
  return Object.freeze({
    ok: missing.length === 0,
    arch: 'xtensa',
    chip: TARGET_PROFILE_ESP32S3,
    registers,
    epc,
    cause,
    excvaddr: vaddr,
    fault: cause !== null && cause !== 0,
    missing: Object.freeze([...missing]),
  });
}
Object.defineProperties(decodeEsp32S3Fault, {
  decode: { value: decodeEsp32S3Fault, enumerable: true },
  registerNames: { value: ESP32S3_FAULT_REGISTER_NAMES, enumerable: true },
});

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

/** 由 profile 的 deviceRef 形状解析 `esp32s3:<MAC>`；非法返回 null（行为与既有正则一致）。 */
export function parseTargetDeviceRef(deviceRef, profile = ESP32S3_TARGET_PROFILE) {
  const text = textOf(deviceRef);
  if (text === null || !isPlainObject(profile)) return null;
  const pattern = profile.chip?.deviceRefPattern;
  if (!(pattern instanceof RegExp)) return null;
  const match = pattern.exec(text);
  if (match === null) return null;
  const mac = upperOf(match[1]);
  if (mac === null || !TARGET_DEVICE_MAC_PATTERN.test(mac)) return null;
  return { deviceId: `${profile.chip.deviceIdPrefix}:${mac}`, mac };
}

function macOfValue(value) {
  const text = textOf(value);
  if (text === null) return null;
  if (TARGET_DEVICE_MAC_PATTERN.test(text)) return text.toUpperCase();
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

/**
 * ESP32-S3 目标身份校验（纯只读，不创建会话/进程）：
 * 输入 deviceRef/target/expectedMac 与已发现探针，核对两者 MAC 一致。
 */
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
Object.defineProperty(verifyEsp32S3Identity, 'readOnly', { value: true, enumerable: true });

export const ESP32S3_TARGET_PROFILE = Object.freeze({
  profileRef: TARGET_PROFILE_ESP32S3,
  arch: 'xtensa',
  architecture: Object.freeze({
    arch: 'xtensa',
    endian: 'little',
    cores: Object.freeze(['esp32s3.cpu0', 'esp32s3.cpu1']),
    activeCore: 'esp32s3.cpu0',
  }),
  chip: Object.freeze({
    name: TARGET_PROFILE_ESP32S3,
    chipKey: TARGET_PROFILE_ESP32S3,
    profileRef: TARGET_PROFILE_ESP32S3,
    deviceIdPrefix: TARGET_PROFILE_ESP32S3,
    deviceRefPattern: /^esp32s3:([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})$/i,
    vendorId: '303A',
    productId: '1001',
    probeProtocol: 'esp-usb-jtag',
    probeTransport: 'usb-serial',
    taskSymbolNames: ESP32S3_TASK_SYMBOL_NAMES,
  }),
  memoryRegions: MEMORY_REGIONS,
  registerSchema: REGISTER_SCHEMA,
  faultDecoder: decodeEsp32S3Fault,
  identityVerifier: verifyEsp32S3Identity,
});

export const TARGET_PROFILES = Object.freeze({
  [TARGET_PROFILE_ESP32S3]: ESP32S3_TARGET_PROFILE,
});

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
  return null;
}

function validateTargetProfileProfile(profile) {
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
  if (!isPlainObject(profile.architecture) || profile.architecture.arch !== profile.arch) {
    return {
      ok: false,
      code: 'target/invalid-profile',
      reason: 'invalid-architecture-description',
      message: 'target profile architecture description must match arch',
      details: { profileRef, arch: profile.arch },
    };
  }
  if (!isPlainObject(profile.chip)
    || textOf(profile.chip.name) === null
    || textOf(profile.chip.deviceIdPrefix) === null
    || !(profile.chip.deviceRefPattern instanceof RegExp)) {
    return {
      ok: false,
      code: 'target/invalid-profile',
      reason: 'invalid-chip-description',
      message: 'target profile requires a chip description with name, deviceIdPrefix and deviceRefPattern',
      details: { profileRef },
    };
  }
  const memoryProblem = validateMemoryRegions(profile.memoryRegions);
  if (memoryProblem !== null) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-memory-regions', message: memoryProblem, details: { profileRef } };
  }
  const registerProblem = validateRegisterSchema(profile.registerSchema);
  if (registerProblem !== null) {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-register-schema', message: registerProblem, details: { profileRef } };
  }
  if (typeof profile.faultDecoder !== 'function') {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-fault-decoder', message: 'target profile faultDecoder must be a function', details: { profileRef } };
  }
  if (typeof profile.identityVerifier !== 'function') {
    return { ok: false, code: 'target/invalid-profile', reason: 'invalid-identity-verifier', message: 'target profile identityVerifier must be a function', details: { profileRef } };
  }
  return { ok: true, profileRef };
}

export function targetProfileProblem(profile) {
  const checked = validateTargetProfileProfile(profile);
  return checked.ok ? null : checked.message;
}

export function assertTargetProfile(profile) {
  const checked = validateTargetProfileProfile(profile);
  if (!checked.ok) {
    const error = new TypeError(checked.message);
    error.code = checked.code;
    error.reason = checked.reason;
    error.details = { ...(checked.details ?? {}), reason: checked.reason };
    throw error;
  }
  return profile;
}

export class TargetProfileRegistry {
  #profiles = new Map();
  #byArch = new Map();

  constructor(initialProfiles = []) {
    if (!Array.isArray(initialProfiles)) throw new TypeError('initialProfiles must be an array');
    for (const profile of initialProfiles) this.register(profile);
  }

  register(profile) {
    const checked = validateTargetProfileProfile(profile);
    if (!checked.ok) {
      throw profileError(checked.code, checked.reason, checked.message, checked.details ?? {});
    }
    if (this.#profiles.has(checked.profileRef)) {
      throw profileError('target/duplicate-profile', 'duplicate-profile',
        `target profile already registered: ${checked.profileRef}`, { profileRef: checked.profileRef });
    }
    this.#profiles.set(checked.profileRef, profile);
    const archList = this.#byArch.get(profile.arch) ?? [];
    archList.push(checked.profileRef);
    this.#byArch.set(profile.arch, archList);
    return profile;
  }

  get(profileRef) {
    if (typeof profileRef !== 'string') return null;
    return this.#profiles.get(profileRef.trim()) ?? null;
  }

  has(profileRef) {
    return this.get(profileRef) !== null;
  }

  list() {
    return [...this.#profiles.values()];
  }

  listByArch(arch) {
    if (typeof arch !== 'string') return [];
    return (this.#byArch.get(arch.trim()) ?? []).map((ref) => this.#profiles.get(ref));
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

export function createTargetProfileRegistry(initialProfiles = []) {
  return new TargetProfileRegistry(initialProfiles);
}

export function createDefaultTargetProfileRegistry() {
  return new TargetProfileRegistry([ESP32S3_TARGET_PROFILE]);
}


/** 契约命名别名：目标配置校验器（normalize/problem/assert 同源）。 */
export const TargetProfile = Object.freeze({
  problem: targetProfileProblem,
  assert: assertTargetProfile,
});
