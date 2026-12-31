/**
 * 目标配置注册表（L1，纯描述/校验，不创建进程、不连接探针）。
 *
 * 阶段1只注册真实使用的 ESP32-S3 具名 profile，不预造 arm/riscv 等尚无实现的枚举。
 * 目标描述区分 chip 描述与 arch；内存读区、寄存器名与 fault 寄存器直接复用
 * debug-tools-contract 的冻结事实，identityVerifier 为纯内存只读校验。
 */

import { failure } from './operation-result.js';
import { MAC_PATTERN } from './probe-registry.js';
import {
  DEBUG_READ_RANGES,
  DEBUG_REGISTER_NAMES,
  registerNameHasSideEffect,
} from './debug-tools-contract.js';

export const TARGET_PROFILE_ESP32S3 = 'esp32s3';
const TARGET_ARCH_VALUES = Object.freeze(['xtensa']);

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
  names: DEBUG_REGISTER_NAMES,
  faultRegisters: ESP32S3_FAULT_REGISTER_NAMES,
  hasSideEffect: registerNameHasSideEffect,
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

export const ESP32S3_TARGET_PROFILE = Object.freeze({
  profileRef: TARGET_PROFILE_ESP32S3,
  arch: 'xtensa',
  chip: Object.freeze({
    name: TARGET_PROFILE_ESP32S3,
    deviceIdPrefix: TARGET_PROFILE_ESP32S3,
    deviceRefPattern: new RegExp(`^${TARGET_PROFILE_ESP32S3}:([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})$`, 'i'),
    taskSymbolNames: ESP32S3_TASK_SYMBOL_NAMES,
  }),
  memoryRegions: MEMORY_REGIONS,
  registerSchema: REGISTER_SCHEMA,
  identityVerifier: verifyEsp32S3Identity,
});

/** 由 profile 的 deviceRef 形状解析 `esp32s3:<MAC>`；非法返回 null。 */
export function parseTargetDeviceRef(deviceRef, profile = ESP32S3_TARGET_PROFILE) {
  const text = textOf(deviceRef);
  if (text === null || !isPlainObject(profile)) return null;
  const pattern = profile.chip?.deviceRefPattern;
  if (!(pattern instanceof RegExp)) return null;
  const match = pattern.exec(text);
  if (match === null) return null;
  const mac = upperOf(match[1]);
  if (mac === null || !MAC_PATTERN.test(mac)) return null;
  return { deviceId: `${profile.chip.deviceIdPrefix}:${mac}`, mac };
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
  return new TargetProfileRegistry([ESP32S3_TARGET_PROFILE]);
}
