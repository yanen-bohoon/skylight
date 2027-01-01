/**
 * 明窗目标板卡发现与四通道统一闭环 P1：Host 身份枚举层证据签发入口（L0 纯模块，无 I/O）。
 *
 * 这是唯一能铸造真实 Host 证据的模块：只有它 import 底层登记表
 * `bench-host-evidence.js` 的登记入口 `registerHostEvidenceSnapshot`。
 * `host/bench-contract.js` 的兼容导出 `createHostEvidence` 只返回结构化失败
 * `bench/host-issuer-required`，不依赖本模块（无循环依赖）。
 *
 * 依赖方向：bench-host-issuer.js → bench-contract.js（常量/规范化纯函数）
 *             bench-host-issuer.js → bench-host-evidence.js（登记侧）
 *             bench-contract.js → bench-host-evidence.js（只读侧）
 */

import {
  BENCH_ERROR_CODES,
  ROLE_ALLOWED_STABLE_ID_KINDS,
  STABLE_ID_KINDS,
  STABLE_ID_ROLES,
  benchFailure,
  canonicalIdentityForKind,
  forbiddenSecretFailure,
  identitySourceFailure,
  normalizeHostInstanceContext,
  normalizeVidPidPair,
  snapshotTopFields,
} from './bench-contract.js';
import { registerHostEvidenceSnapshot } from './bench-host-evidence.js';

const hasOwn = (value, key) => Object.hasOwn(value, key);
const HOST_EVIDENCE_BRAND = Symbol('skylight-bench-host-evidence');

const HOST_EVIDENCE_ALLOWED_FIELDS = Object.freeze([
  'kind',
  'identitySource',
  'role',
  'serial',
  'value',
  'mac',
  'rawMac',
  'uid',
  'uid24',
  'hostRef',
  'hostKeyFingerprint',
  'fingerprint',
  'vendorId',
  'productId',
  'vid',
  'pid',
  'containerId',
  'container',
  'instanceToken',
  'instanceId',
  'enumerationInstance',
  'enumerationToken',
  'enumerationInstanceToken',
  'pnpInstance',
  'pnpInstanceId',
  'portPath',
  'devicePath',
]);

function unstableIdentity(message, details = {}, reason = 'unstable-device-id') {
  return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, message, details, reason);
}

function safeString(value, fallback = '[unprintable]') {
  try {
    return typeof value === 'string' ? value : String(value);
  } catch {
    return fallback;
  }
}

function isCleanPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * Host 枚举层专用的身份证据工厂。
 *
 * 返回冻结对象，带模块私有 Symbol 说明标记（不可枚举、不可序列化），并把冻结快照登记进
 * `bench-host-evidence.js` 的私有 WeakSet/WeakMap；判定只认登记表成员身份 + 私有 payload。
 * 只有本工厂（Host 枚举层）能签发真实证据；客户端普通 JSON 对象与反射 Symbol 副本无法伪造。
 */
export function createHostEvidence(input) {
  try {
    return createHostEvidenceCore(input);
  } catch {
    return unstableIdentity('host evidence input cannot be read', {}, 'invalid-evidence-input');
  }
}

function createHostEvidenceCore(input) {
  if (!isCleanPlainObject(input)) {
    return unstableIdentity('host evidence input must be a plain object', {}, 'invalid-evidence-input');
  }
  const inputSnap = snapshotTopFields(input, 'reject');
  if (!inputSnap.ok) {
    return unstableIdentity('host evidence input cannot be read as plain data', {}, 'invalid-evidence-input');
  }
  input = inputSnap.value;
  const secretFailure = forbiddenSecretFailure(input, 'hostEvidence');
  if (secretFailure !== null) return secretFailure;
  for (const key of Object.getOwnPropertyNames(input)) {
    if (!HOST_EVIDENCE_ALLOWED_FIELDS.includes(key)) {
      return unstableIdentity(`host evidence has unknown field ${key}`, { field: key }, 'unknown-evidence-field');
    }
  }
  const kind = input.kind;
  if (!STABLE_ID_KINDS.includes(kind)) {
    return unstableIdentity(`stable identity kind ${safeString(kind)} is not supported`, { kind: kind ?? null }, 'stable-id-kind-unknown');
  }
  const source = input.identitySource;
  const sourceFailure = identitySourceFailure(kind, source);
  if (sourceFailure !== null) return sourceFailure;
  let role = null;
  if (hasOwn(input, 'role') && input.role !== undefined && input.role !== null) {
    role = input.role;
    if (role === 'rtt') {
      return benchFailure(
        BENCH_ERROR_CODES.RTT_NOT_BINDABLE,
        'RTT is derived from debug and never gets a stable device identity',
        { role },
        'rtt-not-bindable',
      );
    }
    if (!STABLE_ID_ROLES.includes(role)) {
      return benchFailure(
        BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE,
        `role ${safeString(role)} cannot own a bench stable device identity`,
        { role, allowed: STABLE_ID_ROLES },
        'unsupported-binding-role',
      );
    }
    if (!ROLE_ALLOWED_STABLE_ID_KINDS[role].includes(kind)) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        `role ${role} cannot use stable identity kind ${kind}`,
        { role, kind, allowed: ROLE_ALLOWED_STABLE_ID_KINDS[role] },
        'role-kind-mismatch',
      );
    }
  }
  const normalized = canonicalIdentityForKind(kind, input);
  if (!normalized.ok) return normalized;
  const auxiliary = normalizeVidPidPair(input.vendorId ?? input.vid, input.productId ?? input.pid);
  if (!auxiliary.ok) {
    return unstableIdentity('vendorId/productId auxiliary evidence is malformed', { reason: auxiliary.reason }, auxiliary.reason);
  }
  const instance = normalizeHostInstanceContext(input);
  if (!instance.ok) return instance;

  const payload = Object.freeze({
    ok: true,
    kind,
    identitySource: source,
    canonical: normalized.canonical,
    role,
    hostRef: normalized.hostRef ?? null,
    fingerprintToken: normalized.fingerprintToken ?? null,
    vidPid: auxiliary.vidPid,
    instanceContext: instance.instanceContext,
    containerId: instance.containerId,
    instanceToken: instance.instanceToken,
    pnpInstance: instance.pnpInstance,
  });
  const evidence = { ...payload };
  Object.defineProperty(evidence, HOST_EVIDENCE_BRAND, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.freeze(evidence);
  registerHostEvidenceSnapshot(evidence, payload);
  return evidence;
}
