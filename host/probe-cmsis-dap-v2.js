/**
 * 通用 CMSIS-DAP v2 (WinUSB) 探针枚举与严格物理唯一绑定（L1，纯数据/校验）。
 *
 * - 只接受注入的设备 provider（或直接传入候选数组）；本模块不 import serialport、
 *   不启动 PowerShell/子进程、不调用任何原生 USB/WinUSB 枚举入口，也不创建调试适配器。
 *   未注入 provider 时 fail closed 返回结构化错误，绝不猜测或偷跑真实枚举。
 * - WinUSB 设备路径必须严格符合 Windows 接口路径形态（`\\?\usb#vid_xxxx&pid_xxxx[&mi_xx]#...#{guid}`），
 *   序列号必须由 provider 显式给出并落在 profile 的序列号规则内；绝不从路径实例段猜测序列号。
 * - 唯一性按完整候选集统计后再绑定：重复路径、同序列号多路径/多接口、跨 VID/PID 重复序列号
 *   一律把相关候选全部结构化拒绝，不选首个、不依赖遍历顺序；无关的唯一设备仍可绑定。
 * - VID/PID 白名单（profile.vidPidWhitelist）只做筛选，不参与也不降低物理唯一性判定；
 *   候选或描述符注入 capabilities/caps/dapInfo/protocolVersion 等能力字段一律拒绝。
 */

import { canonicalPortPath } from './physical-port-lock.js';
import {
  CMSIS_DAP_V2_PROBE_PROFILE,
  CMSIS_DAP_V2_SERIAL_PATTERN,
  createProbeRegistry,
  injectedCapabilityFieldOf,
  physicalIdOf,
  probeProfileAllowsVidPid,
} from './probe-registry.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyText = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const upperOf = (value) => {
  const text = nonEmptyText(value);
  return text === null ? null : text.toUpperCase();
};

const WINUSB_PATH_MAX_LENGTH = 1024;
const WINUSB_DEVICE_PATH_PATTERN = /^\\\\\?\\usb#vid_([0-9a-f]{4})&pid_([0-9a-f]{4})(?:&mi_([0-9a-f]{2}))?#([^#\\/\s\u0000-\u001f\u007f?*"<>|]+)#\{([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}$/i;
const PATH_FIELDS = Object.freeze(['path', 'devicePath', 'deviceInterfacePath', 'locator']);
const PATH_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

function probeBindingError(code, reason, message, details = {}) {
  return {
    code,
    reason,
    message,
    details: { ...details, reason },
  };
}

/**
 * 严格解析 Windows WinUSB 设备接口路径。
 * 只接受 `\\?\usb#vid_xxxx&pid_xxxx[&mi_xx]#<instance>#{interface-guid}`；
 * 空白填充、控制字符、缺 VID/PID、非法 GUID、超长路径、相对路径等全部拒绝。
 */
export function parseWinUsbDevicePath(value) {
  if (typeof value !== 'string') {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path', 'winusb-path-invalid', 'WinUSB device path must be a string'),
    };
  }
  if (value.length === 0 || value.length > WINUSB_PATH_MAX_LENGTH) {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path', 'winusb-path-invalid', 'WinUSB device path is empty or too long'),
    };
  }
  if (value !== value.trim() || PATH_CONTROL_PATTERN.test(value)) {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path', 'winusb-path-invalid', 'WinUSB device path has padding or control characters'),
    };
  }
  const match = WINUSB_DEVICE_PATH_PATTERN.exec(value);
  if (match === null) {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path', 'winusb-path-invalid', 'WinUSB device path is malformed', { path: value }),
    };
  }
  const canonicalPath = canonicalPortPath(value);
  if (canonicalPath === null) {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path', 'winusb-path-invalid', 'WinUSB device path cannot be canonicalized', { path: value }),
    };
  }
  return {
    ok: true,
    value: Object.freeze({
      raw: value,
      canonicalPath,
      pathKey: `winusb:${canonicalPath}`,
      vendorId: match[1].toUpperCase(),
      productId: match[2].toUpperCase(),
      interfaceNumber: match[3] === undefined ? null : match[3].toUpperCase(),
      instanceId: match[4],
      interfaceGuid: match[5].toLowerCase(),
    }),
  };
}

export function cmsisDapV2ProbeRefOf({ vid = null, pid = null, serial = null } = {}) {
  const vendor = upperOf(vid);
  const product = upperOf(pid);
  const serialText = upperOf(serial);
  if (vendor === null || product === null || serialText === null) return null;
  if (!/^[0-9A-F]{4}$/.test(vendor) || !/^[0-9A-F]{4}$/.test(product)) return null;
  if (!CMSIS_DAP_V2_SERIAL_PATTERN.test(serialText)) return null;
  return `winusb:${vendor}:${product}:${serialText}`;
}

function normalizeInterfaceNumber(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    return value.toString(16).toUpperCase().padStart(2, '0');
  }
  if (typeof value !== 'string') return null;
  const text = value.trim().toUpperCase();
  if (/^0X[0-9A-F]{1,2}$/.test(text)) return text.slice(2).padStart(2, '0');
  if (/^[0-9A-F]{1,2}$/.test(text)) return text.padStart(2, '0');
  return null;
}

function pathFieldsOf(raw) {
  const provided = [];
  for (const field of PATH_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(raw, field) && raw[field] !== undefined && raw[field] !== null) {
      provided.push({ field, value: raw[field] });
    }
  }
  if (provided.length === 0) {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path', 'winusb-path-missing', 'WinUSB candidate requires a device interface path'),
    };
  }
  for (const entry of provided) {
    if (typeof entry.value !== 'string') {
      return {
        ok: false,
        error: probeBindingError('probe/invalid-path', 'winusb-path-invalid', 'WinUSB device path must be a string', { field: entry.field }),
      };
    }
  }
  const first = provided[0].value;
  if (provided.some((entry) => entry.value !== first)) {
    return {
      ok: false,
      error: probeBindingError('probe/invalid-path', 'winusb-path-conflict', 'WinUSB candidate provides conflicting path fields'),
    };
  }
  const parsed = parseWinUsbDevicePath(first);
  if (!parsed.ok) return parsed;
  return { ok: true, value: parsed.value };
}

function providedIdentityValue(raw, fields) {
  const values = [];
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(raw, field) && raw[field] !== undefined && raw[field] !== null) {
      values.push({ field, value: raw[field] });
    }
  }
  return values;
}

function validateCandidateIdentityFields(raw, pathInfo) {
  for (const [fields, pathValue, label] of [
    [['vid', 'vendorId'], pathInfo.vendorId, 'vid'],
    [['pid', 'productId'], pathInfo.productId, 'pid'],
  ]) {
    const values = providedIdentityValue(raw, fields);
    for (const entry of values) {
      const normalized = upperOf(entry.value);
      if (normalized === null || normalized !== pathValue) {
        return probeBindingError('probe/identity-mismatch', 'winusb-identity-mismatch',
          `candidate ${entry.field} does not match WinUSB device path ${label}`,
          { field: entry.field, provided: normalized, path: pathInfo.raw });
      }
    }
  }
  const interfaces = providedIdentityValue(raw, ['mi', 'interfaceNumber']);
  for (const entry of interfaces) {
    const normalized = normalizeInterfaceNumber(entry.value);
    if (normalized === null || normalized !== pathInfo.interfaceNumber) {
      return probeBindingError('probe/identity-mismatch', 'winusb-identity-mismatch',
        `candidate ${entry.field} does not match WinUSB device path interface`,
        { field: entry.field, provided: normalized, path: pathInfo.raw });
    }
  }
  return null;
}

function serialOf(raw, profile) {
  const values = providedIdentityValue(raw, ['serial', 'serialNumber']);
  if (values.length === 0) {
    return { error: probeBindingError('probe/identity-incomplete', 'serial-missing', 'CMSIS-DAP v2 candidate requires an explicit serial number') };
  }
  const first = values[0].value;
  for (const entry of values) {
    if (entry.value !== first) {
      return { error: probeBindingError('probe/identity-mismatch', 'serial-mismatch', 'candidate provides conflicting serial fields') };
    }
  }
  if (typeof first !== 'string') {
    return { error: probeBindingError('probe/identity-incomplete', 'serial-invalid', 'CMSIS-DAP v2 candidate serial number must be a string') };
  }
  if (first.trim() === '') {
    return { error: probeBindingError('probe/identity-incomplete', 'serial-missing', 'CMSIS-DAP v2 candidate serial number is empty') };
  }
  if (first !== first.trim() || !profile.serialPattern.test(first)) {
    return { error: probeBindingError('probe/identity-incomplete', 'serial-invalid', 'CMSIS-DAP v2 candidate serial number is invalid') };
  }
  return { serial: first.toUpperCase() };
}

function analyzeCandidate(raw, profile) {
  const entry = {
    raw,
    pathInfo: null,
    identity: null,
    filtered: false,
    error: null,
  };
  if (!isPlainObject(raw)) {
    entry.error = probeBindingError('probe/invalid', 'invalid-descriptor', 'probe candidate must be an object');
    return entry;
  }
  // 路径先解析，便于即使候选其他字段非法也把同路径冲突纳入完整候选集统计。
  const pathOutcome = pathFieldsOf(raw);
  if (pathOutcome.ok) entry.pathInfo = pathOutcome.value;

  if (profile.rejectInjectedCapabilities === true) {
    const field = injectedCapabilityFieldOf(raw);
    if (field !== null) {
      entry.error = probeBindingError('probe/capability-injected', 'injected-probe-capability',
        `probe candidate must not inject capability field ${field}`, { field });
      return entry;
    }
  }
  if (!pathOutcome.ok) {
    entry.error = pathOutcome.error;
    return entry;
  }
  const pathInfo = pathOutcome.value;
  const identityError = validateCandidateIdentityFields(raw, pathInfo);
  if (identityError !== null) {
    entry.error = identityError;
    return entry;
  }
  if (!probeProfileAllowsVidPid(profile, pathInfo.vendorId, pathInfo.productId)) {
    entry.filtered = true;
    return entry;
  }
  const serialOutcome = serialOf(raw, profile);
  if (serialOutcome.error !== undefined) {
    entry.error = serialOutcome.error;
    return entry;
  }
  const serial = serialOutcome.serial;
  entry.identity = Object.freeze({
    vid: pathInfo.vendorId,
    pid: pathInfo.productId,
    serial,
    physicalId: physicalIdOf({ vid: pathInfo.vendorId, pid: pathInfo.productId, serial, profile }),
    probeRef: cmsisDapV2ProbeRefOf({ vid: pathInfo.vendorId, pid: pathInfo.productId, serial }),
  });
  return entry;
}

function conflictErrorFor(entry, { pathCounts, serialGroups }) {
  const pathKey = entry.pathInfo.pathKey;
  const identity = entry.identity;
  if ((pathCounts.get(pathKey) ?? 0) > 1) {
    return probeBindingError('probe/ambiguous', 'duplicate-winbus-path',
      '多个候选指向同一 WinUSB 设备路径，拒绝猜测目标',
      { path: entry.pathInfo.raw, probeRef: identity.probeRef });
  }
  const peers = serialGroups.get(identity.serial) ?? [];
  if (peers.length > 1) {
    const sameVidPid = peers.filter((peer) => peer.identity.vid === identity.vid && peer.identity.pid === identity.pid);
    const distinctPaths = new Set(sameVidPid.map((peer) => peer.pathInfo.pathKey));
    const distinctInterfaces = new Set(sameVidPid.map((peer) => peer.pathInfo.interfaceNumber ?? ''));
    if (sameVidPid.length > 1 && (distinctPaths.size > 1 || distinctInterfaces.size > 1)) {
      return probeBindingError('probe/ambiguous', 'multiple-interfaces-for-serial',
        '同一序列号匹配到多个 WinUSB 路径/接口，存在多接口歧义，拒绝绑定',
        { path: entry.pathInfo.raw, probeRef: identity.probeRef, serial: identity.serial });
    }
    if (distinctPaths.size > 1 || new Set(peers.map((peer) => `${peer.identity.vid}:${peer.identity.pid}`)).size > 1) {
      return probeBindingError('probe/ambiguous', 'duplicate-serial-identity',
        '同一序列号在不同 VID/PID 或路径下重复出现，VID/PID 白名单不能降低唯一性，拒绝绑定',
        { path: entry.pathInfo.raw, probeRef: identity.probeRef, serial: identity.serial });
    }
    return probeBindingError('probe/ambiguous', 'duplicate-physical-identity',
      '物理探针身份重复，拒绝绑定',
      { path: entry.pathInfo.raw, probeRef: identity.probeRef, serial: identity.serial });
  }
  return null;
}

function errorRecord(error, entry) {
  const path = entry?.pathInfo?.raw ?? (typeof entry?.raw?.path === 'string' ? entry.raw.path : null);
  return {
    ...error,
    ...(path === null ? {} : { path }),
    ...(entry?.identity?.probeRef ? { probeRef: entry.identity.probeRef } : {}),
  };
}

function publicError(error, entry) {
  const record = errorRecord(error, entry);
  return Object.freeze({
    code: record.code,
    reason: record.reason,
    message: record.message,
    path: record.path ?? null,
    probeRef: record.probeRef ?? null,
    details: record.details,
  });
}

/**
 * 纯同步绑定：对完整候选集做路径/序列号/接口冲突统计，只返回唯一可证明的探针。
 * 任何冲突或非法候选只进入 errors，绝不以遍历顺序选首个；VID/PID 不在白名单的候选
 * 只计 filtered，不产生绑定结果也不影响其他独立候选。
 */
export function bindCmsisDapV2Candidates(candidates, { profile = CMSIS_DAP_V2_PROBE_PROFILE } = {}) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  const registry = createProbeRegistry([], { profile });
  const entries = candidates.map((raw) => analyzeCandidate(raw, profile));

  const pathCounts = new Map();
  for (const entry of entries) {
    if (entry.pathInfo === null) continue;
    const key = entry.pathInfo.pathKey;
    pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1);
  }
  const serialGroups = new Map();
  for (const entry of entries) {
    if (entry.identity === null) continue;
    const list = serialGroups.get(entry.identity.serial);
    if (list === undefined) serialGroups.set(entry.identity.serial, [entry]);
    else list.push(entry);
  }

  const probes = [];
  const errors = [];
  let filtered = 0;
  for (const entry of entries) {
    if (entry.error !== null) {
      errors.push(publicError(entry.error, entry));
      continue;
    }
    if (entry.filtered) {
      filtered += 1;
      continue;
    }
    const conflict = conflictErrorFor(entry, { pathCounts, serialGroups });
    if (conflict !== null) {
      errors.push(publicError(conflict, entry));
      continue;
    }
    const descriptorInput = {
      probeRef: entry.identity.probeRef,
      transport: profile.transport,
      protocol: profile.protocol,
      vid: entry.identity.vid,
      pid: entry.identity.pid,
      serial: entry.identity.serial,
      locator: entry.pathInfo.raw,
    };
    let descriptor;
    try {
      descriptor = registry.register(descriptorInput);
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
      devicePath: entry.pathInfo.raw,
      interfaceNumber: entry.pathInfo.interfaceNumber,
      identitySource: 'winusb-serial-number',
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

/**
 * 异步枚举入口：只调用调用方注入的 `listDevices`/`provider`。
 * 未注入时直接返回 provider-missing 结构化失败，绝不回退到真实 USB/WinUSB 枚举或子进程。
 */
export async function enumerateCmsisDapV2Probes({
  listDevices = null,
  provider = null,
  profile = CMSIS_DAP_V2_PROBE_PROFILE,
} = {}) {
  const enumerate = listDevices ?? provider;
  if (typeof enumerate !== 'function') {
    return enumerationFailure(
      'probe/enumeration-unavailable',
      'winusb-enumeration-provider-missing',
      'CMSIS-DAP v2 枚举需要注入设备 provider；本模块不调用真实 USB/WinUSB 枚举入口',
    );
  }
  let rawDevices;
  try {
    rawDevices = await enumerate();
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
  return bindCmsisDapV2Candidates(rawDevices, { profile });
}

export { CMSIS_DAP_V2_PROBE_PROFILE };
