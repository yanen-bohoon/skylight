/**
 * DOT-008：仅启动器持有的受限设备访问能力。
 *
 * 启动器（上游进程）在拉起 Host 时通过启动边界注入一份受版本约束的能力信封；Host
 * 只在 app/main.mjs 启动时解析一次，派生独立于人类 shell 的受限身份（root=false、
 * actor=launcher、无 shutdownHost/humanTerminalInput），注册一次性内存令牌，并把
 * 绑定的项目/设备范围按 expectedRevision 写入 Host 私有设备访问表。
 *
 * 项目可写文件、请求参数、枚举结果或项目令牌都无法产生这份身份；无输入时完全不触碰
 * 访问表；显式空集合撤销立即生效；过期/不可验证的信封以结构化原因拒绝。
 */

import { accessRefFingerprint, normalizeDeviceAccessRef } from './device-access-registry.js';
import { resolveProjectKey } from './project-scope.js';

export const LAUNCHER_CAPABILITY_ENV = 'SKYLIGHT_LAUNCHER_CAPABILITY';
export const LAUNCHER_CAPABILITY_VERSION = 1;
// 动作名刻意不带点分形状，避免被公开动作名协议守卫误判为新公开族。
export const LAUNCHER_DEVICE_ACCESS_GET = 'launcher-device-access-get';
export const LAUNCHER_DEVICE_ACCESS_SET = 'launcher-device-access-set';
export const LAUNCHER_ACTIONS = Object.freeze([
  LAUNCHER_DEVICE_ACCESS_GET,
  LAUNCHER_DEVICE_ACCESS_SET,
]);

const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const MAX_DEVICE_REFS = 64;
const ENVELOPE_KEYS = Object.freeze([
  'version', 'token', 'projectKey', 'devices', 'expectedRevision', 'issuedAt', 'expiresAt',
]);

/** 启动器受限身份的能力表：不包含 human/root 任何能力，也不借 shutdownHost。 */
export const LAUNCHER_CAPABILITIES = Object.freeze({
  shutdownHost: false,
  humanTerminalInput: false,
  agentWriteAudit: false,
  mcpProjectHint: false,
  launcherDeviceAccess: true,
});

export class LauncherCapabilityError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LauncherCapabilityError';
    this.code = code;
    if (details !== null && typeof details === 'object' && Object.keys(details).length > 0) {
      this.details = details;
    }
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function invalid(message, reason = 'launcher-capability-invalid', extra = {}) {
  return new LauncherCapabilityError('session/validation-failed', message, { reason, ...extra });
}

function freezeRef(ref) {
  return Object.freeze({
    deviceId: ref.deviceId,
    target: Object.freeze({ ...ref.target }),
    probe: Object.freeze({ ...ref.probe }),
  });
}

/** 从启动边界取原始输入：显式启动器选项优先，否则启动器注入的环境变量；都缺省=无输入。 */
export function launcherCapabilityInputOf({ launcherCapability = undefined, env = {} } = {}) {
  if (launcherCapability !== undefined && launcherCapability !== null && launcherCapability !== '') {
    return launcherCapability;
  }
  const raw = env !== null && typeof env === 'object' ? env[LAUNCHER_CAPABILITY_ENV] : undefined;
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  return raw;
}

/** 对服务/驱动暴露的环境副本：移除仅启动器能力的原始秘密，不让下层进程读取。 */
export function envWithoutLauncherCapability(env) {
  if (env === null || typeof env !== 'object' || !Object.hasOwn(env, LAUNCHER_CAPABILITY_ENV)) return env;
  const clone = { ...env };
  delete clone[LAUNCHER_CAPABILITY_ENV];
  return clone;
}

/**
 * 严格校验启动器能力信封。任何网络/项目/人工输入都不能绕过：只接受精确字段集合、
 * 受版本约束、绑定项目与完整设备引用数组、受时间窗约束。
 */
export function validateLauncherCapability(raw, { now = Date.now } = {}) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw invalid('launcher capability is not valid JSON');
    }
  }
  if (!isPlainObject(value)) throw invalid('launcher capability must be an object');
  for (const key of Object.keys(value)) {
    if (!ENVELOPE_KEYS.includes(key)) {
      throw invalid(`launcher capability has unknown field ${key}`, 'launcher-capability-invalid', { field: key });
    }
  }
  if (value.version !== LAUNCHER_CAPABILITY_VERSION) {
    throw invalid('launcher capability version is not supported', 'launcher-capability-version-unsupported', {
      version: value.version ?? null,
      supported: LAUNCHER_CAPABILITY_VERSION,
    });
  }
  if (typeof value.token !== 'string' || !BASE64URL_43.test(value.token)) {
    throw new LauncherCapabilityError('host/unauthorized', 'launcher capability token is invalid', {
      reason: 'launcher-capability-token-invalid',
    });
  }
  let projectKey;
  try {
    projectKey = resolveProjectKey(value.projectKey);
  } catch (error) {
    throw invalid(`launcher capability projectKey is invalid: ${error?.message ?? error}`, 'launcher-capability-project-invalid');
  }
  if (!Number.isInteger(value.expectedRevision) || value.expectedRevision < 0) {
    throw invalid('launcher capability expectedRevision must be a non-negative integer', 'launcher-capability-revision-invalid');
  }
  if (!Number.isFinite(value.issuedAt) || !Number.isFinite(value.expiresAt)
    || value.expiresAt <= value.issuedAt) {
    throw invalid('launcher capability issuedAt/expiresAt window is invalid', 'launcher-capability-time-invalid');
  }
  const at = typeof now === 'function' ? now() : now;
  if (at < value.issuedAt) {
    throw new LauncherCapabilityError('host/unauthorized', 'launcher capability is not valid yet', {
      reason: 'launcher-capability-not-yet-valid',
      issuedAt: value.issuedAt,
    });
  }
  if (at >= value.expiresAt) {
    throw new LauncherCapabilityError('host/unauthorized', 'launcher capability expired', {
      reason: 'launcher-capability-expired',
      expiresAt: value.expiresAt,
    });
  }
  if (!Array.isArray(value.devices)) {
    throw invalid('launcher capability devices must be an array', 'launcher-capability-device-ref-invalid');
  }
  if (value.devices.length > MAX_DEVICE_REFS) {
    throw invalid(`launcher capability devices exceeds ${MAX_DEVICE_REFS}`, 'launcher-capability-device-ref-invalid');
  }
  const devices = [];
  const seen = new Set();
  for (const item of value.devices) {
    let normalized;
    try {
      normalized = normalizeDeviceAccessRef(item);
    } catch (error) {
      throw invalid(`launcher capability has invalid device ref: ${error?.message ?? error}`, 'launcher-capability-device-ref-invalid', {
        ...(error?.details?.reason === undefined ? {} : { deviceRefReason: error.details.reason }),
      });
    }
    const fingerprint = accessRefFingerprint(normalized);
    if (seen.has(fingerprint)) {
      throw invalid('launcher capability device refs must be unique', 'launcher-capability-device-duplicate');
    }
    seen.add(fingerprint);
    devices.push(freezeRef(normalized));
  }
  return Object.freeze({
    version: LAUNCHER_CAPABILITY_VERSION,
    token: value.token,
    projectKey,
    devices: Object.freeze(devices),
    expectedRevision: value.expectedRevision,
    issuedAt: value.issuedAt,
    expiresAt: value.expiresAt,
  });
}

/** 能力 → ClientRegistry 内部登记记录（不含令牌本身）。 */
export function launcherRecordOf(capability) {
  return Object.freeze({
    kind: 'launcher',
    actor: 'launcher',
    projectKey: capability.projectKey,
    allowedRefs: capability.devices,
    expiresAt: capability.expiresAt,
    issuedAt: capability.issuedAt,
    capabilityVersion: LAUNCHER_CAPABILITY_VERSION,
  });
}

/** 登记记录 → 设备访问表可验证的受限身份（无 human/root/shutdownHost）。 */
export function launcherCallerFromRecord(record) {
  return Object.freeze({
    kind: 'launcher',
    actor: 'launcher',
    root: false,
    displayKind: 'launcher',
    capabilityVersion: record.capabilityVersion,
    capabilities: LAUNCHER_CAPABILITIES,
    projectKey: record.projectKey,
    allowedRefs: record.allowedRefs,
    expiresAt: record.expiresAt,
  });
}
