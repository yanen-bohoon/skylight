/**
 * 明窗目标板卡发现与四通道统一闭环 P1：L0 纯身份函数（无 I/O、无 Node 内建）。
 *
 * 在 `bench-contract.js` 的常量/schema 之上实现：
 * - 类型化 v1 稳定设备 ID（`bench-v1:<role>:<kind>:<canonical>`）生成与大小写规范化；
 * - 物理等价组 `equivalenceKeys` 与主所有权键 `canonicalOwnershipKey`（跨项目冲突判定）；
 * - targetId/profileRef 解析（仅 esp32s3 / stm32u5a5，arm-cortex-m 等一律拒绝）；
 * - benchId 派生（域分隔 + 版本化规范输入 + 纯 JS SHA-256，取 128 bit 输出 `bench-<32-hex>`）；
 * - 身份证据一致性与 VID/PID 辅助证据判定（克隆 serial 检测）；
 * - SSH 主机归属范围隔离（远端主机外设不冒充本机外设）。
 *
 * 重要设计选择：stableDeviceId 只由 `role + kind + canonical` 组成；VID/PID 不进入 ID，
 * 仅作为辅助证据。所以 VID/PID 变化不会改变 stableDeviceId，但一致性判定会返回
 * `bench/identity-mismatch`（需要重新识别/拒绝绑定）。
 */

import {
  BENCH_ERROR_CODES,
  BENCH_ID_DOMAIN,
  BENCH_ID_HEX_LENGTH,
  BENCH_ID_INPUT_VERSION,
  BENCH_ID_MIN_BITS,
  HOST_REF_PATTERN,
  IDENTITY_SOURCE,
  KIND_ALLOWED_IDENTITY_SOURCES,
  PNP_SERIAL_CANONICAL_PATTERN,
  ROLE_ALLOWED_STABLE_ID_KINDS,
  SSH_HOST_CANONICAL_PATTERN,
  STABLE_DEVICE_ID_PREFIX,
  STABLE_ID_CASE_RULES,
  STABLE_ID_KINDS,
  STABLE_ID_ROLES,
  TARGET_PROFILE_FORMATS,
  USB_SERIAL_CANONICAL_PATTERN,
  benchFailure,
  benchProjectKeyFailure,
  bindableRoleProblem,
  forbiddenSecretFailure,
  identitySourceFailure,
  isLocatorOrPathLike,
  normalizeChipUid24,
  normalizeMacAddress,
  normalizeSshFingerprintToken,
  normalizeTargetId,
  parseStableDeviceId,
  targetProfileFailure,
} from './bench-contract.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasControlChars = (value) => /[\u0000-\u001f\u007f]/u.test(value);

/* ─────────────────────────── 纯 JS SHA-256 ─────────────────────────── */

const SHA256_K = Object.freeze([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_H0 = Object.freeze([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const rotr = (value, bits) => ((value >>> bits) | (value << (32 - bits))) >>> 0;

/** 纯 JS UTF-8 编码，不依赖 Buffer / TextEncoder，保持 L0 无内建依赖。 */
function utf8Bytes(text) {
  const bytes = [];
  for (let index = 0; index < text.length; index += 1) {
    let codePoint = text.charCodeAt(index);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
      } else {
        codePoint = 0xfffd;
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3f), 0x80 | (codePoint & 0x3f));
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return bytes;
}

/** 纯 JS SHA-256（返回 64 位小写十六进制）；L0 禁止 import node:crypto。 */
export function sha256Hex(text) {
  const bytes = utf8Bytes(String(text));
  const bitLength = bytes.length * 8;
  const padded = bytes.slice();
  padded.push(0x80);
  while (padded.length % 64 !== 56) padded.push(0);
  const bitLengthHi = Math.floor(bitLength / 0x100000000) >>> 0;
  const bitLengthLo = bitLength >>> 0;
  padded.push(
    (bitLengthHi >>> 24) & 0xff, (bitLengthHi >>> 16) & 0xff, (bitLengthHi >>> 8) & 0xff, bitLengthHi & 0xff,
    (bitLengthLo >>> 24) & 0xff, (bitLengthLo >>> 16) & 0xff, (bitLengthLo >>> 8) & 0xff, bitLengthLo & 0xff,
  );

  const hash = SHA256_H0.slice();
  const w = new Array(64).fill(0);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const base = offset + i * 4;
      w[i] = (
        ((padded[base] << 24) >>> 0)
        | ((padded[base + 1] << 16) >>> 0)
        | ((padded[base + 2] << 8) >>> 0)
        | (padded[base + 3] >>> 0)
      ) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }
  return hash.map((word) => word.toString(16).padStart(8, '0')).join('');
}

/* ─────────────────────────── 稳定设备 ID ─────────────────────────── */

const SOURCE_TO_KIND = Object.freeze(
  Object.entries(KIND_ALLOWED_IDENTITY_SOURCES).flatMap(([kind, sources]) => sources.map((source) => [source, kind])),
);

function unstableIdentity(message, details = {}, reason = 'unstable-device-id') {
  return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, message, details, reason);
}

function auxiliaryEvidenceOf(input) {
  const vendorValue = input.vendorId ?? input.vid;
  const productValue = input.productId ?? input.pid;
  if (vendorValue === undefined && productValue === undefined) return { ok: true, vidPid: null };
  if (vendorValue === undefined || productValue === undefined) {
    return { ok: false, reason: 'vid-pid-pair-required' };
  }
  if (typeof vendorValue !== 'string' || typeof productValue !== 'string') {
    return { ok: false, reason: 'vid-pid-string-required' };
  }
  const vendor = vendorValue.trim().toUpperCase().replace(/^0X/u, '');
  const product = productValue.trim().toUpperCase().replace(/^0X/u, '');
  if (!/^[0-9A-F]{4}$/u.test(vendor) || !/^[0-9A-F]{4}$/u.test(product)) {
    return { ok: false, reason: 'vid-pid-invalid' };
  }
  return { ok: true, vidPid: `${vendor}:${product}` };
}

function normalizeIdentityForKind(kind, input, source) {
  const sourceFailure = identitySourceFailure(kind, source);
  if (sourceFailure !== null) return sourceFailure;
  switch (kind) {
    case 'usb-serial': {
      const raw = input.serial ?? input.value;
      if (typeof raw !== 'string' || isLocatorOrPathLike(raw)) {
        return unstableIdentity('USB serial must be a stable descriptor serial, not a COM/path/PnP locator', {
          kind,
          value: raw ?? null,
        }, 'locator-or-path');
      }
      if (!USB_SERIAL_CANONICAL_PATTERN.test(raw)) {
        return unstableIdentity('USB serial contains characters outside the canonical alphabet', { kind, value: raw }, 'invalid-usb-serial');
      }
      return { ok: true, canonical: raw };
    }
    case 'pnp-serial': {
      const raw = input.serial ?? input.value;
      if (typeof raw !== 'string' || isLocatorOrPathLike(raw)) {
        return unstableIdentity('PnP serial must be a verified serial token, not a positional PnP instance or path', {
          kind,
          value: raw ?? null,
        }, 'locator-or-path');
      }
      const canonical = raw.toUpperCase();
      if (!PNP_SERIAL_CANONICAL_PATTERN.test(canonical)) {
        return unstableIdentity('PnP serial contains characters outside the canonical alphabet', { kind, value: raw }, 'invalid-pnp-serial');
      }
      return { ok: true, canonical };
    }
    case 'usb-mac': {
      const raw = input.mac ?? input.value;
      const mac = normalizeMacAddress(raw);
      if (mac === null) {
        return unstableIdentity('usb-mac identity requires a full 6-byte MAC address', { kind, value: raw ?? null }, 'invalid-usb-mac');
      }
      return { ok: true, canonical: mac };
    }
    case 'chip-uid24': {
      const raw = input.uid24 ?? input.uid ?? input.value;
      const uid = normalizeChipUid24(raw);
      if (uid === null) {
        return unstableIdentity('chip-uid24 identity requires a 24-hex 96-bit UID', { kind, value: raw ?? null }, 'invalid-chip-uid24');
      }
      return { ok: true, canonical: uid };
    }
    case 'ssh-host': {
      const hostRef = input.hostRef;
      if (typeof hostRef !== 'string' || !HOST_REF_PATTERN.test(hostRef)) {
        return unstableIdentity('ssh-host identity requires a configured hostRef identifier', {
          kind,
          hostRef: hostRef ?? null,
        }, 'ssh-host-ref-required');
      }
      const rawFingerprint = input.hostKeyFingerprint ?? input.fingerprint;
      if (rawFingerprint === undefined || rawFingerprint === null || rawFingerprint === '') {
        return unstableIdentity('ssh-host identity requires a verified host key fingerprint', {
          kind,
          hostRef,
        }, 'ssh-fingerprint-required');
      }
      const token = normalizeSshFingerprintToken(rawFingerprint);
      if (token === null) {
        return unstableIdentity('ssh host key fingerprint must be SHA256:<43 base64>', {
          kind,
          hostRef,
        }, 'ssh-fingerprint-invalid');
      }
      const canonical = `${hostRef}:${token}`;
      if (!SSH_HOST_CANONICAL_PATTERN.test(canonical)) {
        return unstableIdentity('ssh-host canonical segment is malformed', { kind, canonical }, 'invalid-ssh-host');
      }
      return { ok: true, canonical };
    }
    default:
      return unstableIdentity(`unsupported stable identity kind ${String(kind)}`, { kind }, 'stable-id-kind-unknown');
  }
}

/**
 * 生成类型化 v1 稳定设备 ID：`bench-v1:<role>:<kind>:<canonical>`。
 *
 * 输入必须带 Host 写入的 identitySource；缺失、禁止来源、候选来源或与 kind 错配都会返回
 * `bench/unstable-device-id`。VID/PID 只作为辅助证据保留在 `auxiliary.vidPid`，不进入 ID。
 */
export function createStableDeviceId(input = {}) {
  if (!isPlainObject(input)) {
    return unstableIdentity('stable identity input must be an object', {}, 'invalid-identity-input');
  }
  const secretFailure = forbiddenSecretFailure(input, 'identity');
  if (secretFailure !== null) return secretFailure;
  const { role, kind } = input;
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
      `role ${String(role)} cannot own a bench stable device identity`,
      { role, allowed: STABLE_ID_ROLES },
      'unsupported-binding-role',
    );
  }
  if (!STABLE_ID_KINDS.includes(kind)) {
    return unstableIdentity(`stable identity kind ${String(kind)} is not supported`, { kind: kind ?? null }, 'stable-id-kind-unknown');
  }
  if (!ROLE_ALLOWED_STABLE_ID_KINDS[role].includes(kind)) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `role ${role} cannot use stable identity kind ${kind}`,
      { role, kind, allowed: ROLE_ALLOWED_STABLE_ID_KINDS[role] },
      'role-kind-mismatch',
    );
  }
  const normalized = normalizeIdentityForKind(kind, input, input.identitySource);
  if (!normalized.ok) return normalized;
  const auxiliary = auxiliaryEvidenceOf(input);
  if (!auxiliary.ok) {
    return unstableIdentity('vendorId/productId auxiliary evidence is malformed', { reason: auxiliary.reason }, auxiliary.reason);
  }
  const stableDeviceId = `${STABLE_DEVICE_ID_PREFIX}:${role}:${kind}:${normalized.canonical}`;
  return {
    ok: true,
    stableDeviceId,
    role,
    kind,
    canonical: normalized.canonical,
    caseRule: STABLE_ID_CASE_RULES[kind],
    caseSensitive: STABLE_ID_CASE_RULES[kind] === 'case-sensitive',
    identitySource: input.identitySource,
    auxiliary: Object.freeze({ vidPid: auxiliary.vidPid }),
  };
}

/* ─────────────────────────── 身份证据一致性（克隆 serial） ─────────────────────────── */

function vidPidOf(item) {
  if (item === null || item === undefined) return null;
  if (typeof item === 'object') {
    if (typeof item.auxiliary?.vidPid === 'string') return item.auxiliary.vidPid;
    if (typeof item.vidPid === 'string') return item.vidPid;
  }
  return null;
}

/**
 * 同一 stableDeviceId 的辅助证据一致性判定。
 *
 * - stableDeviceId 不同 → bench/identity-mismatch；
 * - stableDeviceId 相同但 VID/PID 证据不同 → bench/identity-mismatch（克隆 serial 嫌疑）；
 * - 任一侧没有 VID/PID 辅助证据时无法判定不一致，按通过处理。
 */
export function identityEvidenceVerdict(expected, observed) {
  const expectedId = typeof expected === 'string' ? expected : expected?.stableDeviceId;
  const observedId = typeof observed === 'string' ? observed : observed?.stableDeviceId;
  if (typeof expectedId !== 'string' || typeof observedId !== 'string') {
    return unstableIdentity('identity evidence requires stableDeviceId on both sides', {}, 'stable-id-missing');
  }
  if (expectedId !== observedId) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'observed stableDeviceId does not match the expected identity',
      { expected: expectedId, observed: observedId },
      'stable-id-mismatch',
    );
  }
  const expectedVidPid = vidPidOf(expected);
  const observedVidPid = vidPidOf(observed);
  if (expectedVidPid !== null && observedVidPid !== null && expectedVidPid !== observedVidPid) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'same serial appears under a different VID/PID context (possible cloned serial)',
      { stableDeviceId: expectedId, expectedVidPid, observedVidPid },
      'vid-pid-mismatch',
    );
  }
  return {
    ok: true,
    stableDeviceId: expectedId,
    vidPidMatched: expectedVidPid !== null && observedVidPid !== null,
  };
}

/* ─────────────────────────── targetId / profileRef 解析 ─────────────────────────── */

export function resolveTargetProfile(profileRef) {
  const failure = targetProfileFailure(profileRef);
  if (failure !== null) return failure;
  return {
    ok: true,
    profileRef,
    format: TARGET_PROFILE_FORMATS[profileRef],
  };
}

/**
 * 解析并规范化目标身份。
 *
 * 仅允许 esp32s3 / stm32u5a5；arm-cortex-m 等通用 profile 返回
 * `bench/target-profile-unsupported`。身份未确认/缺失返回 `bench/target-unverified`。
 */
export function resolveTargetId(input = {}) {
  const source = typeof input === 'string' ? { targetId: input } : input;
  if (!isPlainObject(source)) {
    return benchFailure(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'target identity input must be an object or targetId string', {}, 'target-id-required');
  }
  if (source.verified === false || source.identityVerified === false || source.confirmed === false) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'target identity is not confirmed',
      { targetId: source.targetId ?? source.deviceRef ?? null },
      'target-unverified',
    );
  }
  let profileRef = source.profileRef;
  if (profileRef !== undefined && profileRef !== null) {
    const profile = resolveTargetProfile(profileRef);
    if (!profile.ok) return profile;
  } else {
    profileRef = null;
  }

  const rawTarget = source.targetId ?? source.deviceRef;
  if (rawTarget !== undefined && rawTarget !== null) {
    if (typeof rawTarget !== 'string') {
      return benchFailure(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'targetId/deviceRef must be a string', { targetId: rawTarget }, 'target-id-required');
    }
    const parsed = normalizeTargetId(rawTarget);
    if (!parsed.ok) return parsed;
    if (profileRef !== null && parsed.profileRef !== profileRef) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        `targetId profile ${parsed.profileRef} does not match profileRef ${profileRef}`,
        { profileRef, targetProfileRef: parsed.profileRef, targetId: parsed.targetId },
        'target-profile-mismatch',
      );
    }
    return {
      ok: true,
      profileRef: parsed.profileRef,
      targetId: parsed.targetId,
      idKind: parsed.idKind,
      canonical: parsed.canonical,
    };
  }

  const mac = source.mac ?? source.rawMac;
  if (mac !== undefined && mac !== null) {
    if (profileRef !== null && profileRef !== 'esp32s3') {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'MAC target identity belongs to profile esp32s3',
        { profileRef, targetId: `esp32s3:${mac}` },
        'target-profile-mismatch',
      );
    }
    const parsed = normalizeTargetId(`esp32s3:${mac}`);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      profileRef: 'esp32s3',
      targetId: parsed.targetId,
      idKind: parsed.idKind,
      canonical: parsed.canonical,
    };
  }

  const uid = source.uid24 ?? source.uid ?? source.value;
  if (uid !== undefined && uid !== null) {
    if (profileRef !== null && profileRef !== 'stm32u5a5') {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'UID24 target identity belongs to profile stm32u5a5',
        { profileRef, targetId: `stm32u5a5:${uid}` },
        'target-profile-mismatch',
      );
    }
    const parsed = normalizeTargetId(`stm32u5a5:${uid}`);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      profileRef: 'stm32u5a5',
      targetId: parsed.targetId,
      idKind: parsed.idKind,
      canonical: parsed.canonical,
    };
  }

  return benchFailure(
    BENCH_ERROR_CODES.TARGET_UNVERIFIED,
    'a verified targetId/mac/uid24 is required before generating a benchId',
    { profileRef },
    'target-unverified',
  );
}

/* ─────────────────────────── benchId 派生与碰撞 ─────────────────────────── */

/**
 * 派生 benchId：`bench-<32-hex>`（128 bit）。
 *
 * 域分隔 `skylight-bench-v1` + 输入版本 + 规范编码的 projectKey / targetId / 排序去重 role-set。
 * 同一输入永远得到同一 ID；角色顺序不影响结果。
 */
export function deriveBenchId(input = {}) {
  if (!isPlainObject(input)) {
    return benchFailure(BENCH_ERROR_CODES.SCOPE_REQUIRED, 'benchId input must be an object with projectKey/targetId/roles', {}, 'scope-required');
  }
  const secretFailure = forbiddenSecretFailure(input, 'benchIdInput');
  if (secretFailure !== null) return secretFailure;
  const projectFailure = benchProjectKeyFailure(input.projectKey);
  if (projectFailure !== null) return projectFailure;
  const target = resolveTargetId({
    profileRef: input.profileRef,
    targetId: input.targetId,
    deviceRef: input.deviceRef,
    mac: input.mac,
    uid: input.uid,
    uid24: input.uid24,
    verified: input.verified,
    identityVerified: input.identityVerified,
  });
  if (!target.ok) return target;

  let rolesInput = input.roles;
  if (rolesInput === undefined && Array.isArray(input.bindings)) {
    rolesInput = input.bindings.map((binding) => (isPlainObject(binding) ? binding.role : undefined));
  }
  if (rolesInput === undefined) rolesInput = [];
  if (!Array.isArray(rolesInput)) {
    return benchFailure(BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE, 'benchId roles must be an array', {}, 'roles-not-array');
  }
  const roleSet = new Set();
  for (const role of rolesInput) {
    const roleFailure = bindableRoleProblem(role);
    if (roleFailure !== null) return roleFailure;
    roleSet.add(role);
  }
  const roles = [...roleSet].sort();
  const canonicalInput = JSON.stringify([
    BENCH_ID_DOMAIN,
    BENCH_ID_INPUT_VERSION,
    input.projectKey,
    target.targetId,
    roles,
  ]);
  const digest = sha256Hex(`${BENCH_ID_DOMAIN}\n${canonicalInput}`);
  const benchId = `bench-${digest.slice(0, BENCH_ID_HEX_LENGTH)}`;
  return {
    ok: true,
    benchId,
    domain: BENCH_ID_DOMAIN,
    version: BENCH_ID_INPUT_VERSION,
    projectKey: input.projectKey,
    targetId: target.targetId,
    profileRef: target.profileRef,
    roles: Object.freeze(roles),
    hashBits: BENCH_ID_HEX_LENGTH * 4,
    minBits: BENCH_ID_MIN_BITS,
  };
}

/** 校验记录里的 benchId 是否确实由 projectKey/targetId/role-set 派生（防止静默换身份）。 */
export function verifyBenchId(record) {
  if (!isPlainObject(record)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record must be an object', {}, 'invalid-bench');
  }
  const derived = deriveBenchId({
    projectKey: record.projectKey,
    profileRef: record.profileRef,
    targetId: record.targetId,
    bindings: record.bindings,
  });
  if (!derived.ok) return derived;
  if (record.benchId !== derived.benchId) {
    return benchFailure(
      BENCH_ERROR_CODES.ID_COLLISION,
      'benchId does not match the canonical derivation from projectKey/targetId/role-set',
      { recorded: record.benchId ?? null, expected: derived.benchId },
      'bench-id-derivation-mismatch',
    );
  }
  return { ok: true, benchId: derived.benchId };
}

/* ─────────────────────────── 物理等价组与所有权键 ─────────────────────────── */

export const EQUIVALENCE_KEY_PREFIX = 'bench-equiv-v1';
export const OWNERSHIP_KEY_PREFIX = 'bench-owner-v1';
export const OWNERSHIP_KEY_DOMAIN = 'skylight-bench-owner-v1';
export const OWNERSHIP_KEY_HEX_LENGTH = 32;
export const EQUIVALENCE_ALIAS_TYPES = Object.freeze(['serial', 'mac', 'uid', 'container', 'pnp-parent', 'ssh-host']);
export const CONTAINER_ID_PATTERN = /^(?:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}|\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\})$/u;

function normalizeContainerId(raw) {
  if (typeof raw !== 'string' || raw !== raw.trim() || hasControlChars(raw)) return null;
  const bare = raw.startsWith('{') && raw.endsWith('}') ? raw.slice(1, -1) : raw;
  if (!CONTAINER_ID_PATTERN.test(raw) || !/^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/u.test(bare)) {
    return null;
  }
  return bare.toUpperCase();
}

function normalizePnpParent(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim() || raw.length > 512 || hasControlChars(raw)) {
    return null;
  }
  return raw.toUpperCase();
}

function scopeOfHostRef(value, label) {
  if (value === undefined || value === null || value === 'local') return { ok: true, scope: 'local' };
  if (typeof value !== 'string' || !HOST_REF_PATTERN.test(value)) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `${label} must be "local" or a configured ssh hostRef`,
      { [label]: value },
      'invalid-host-scope',
    );
  }
  return { ok: true, scope: `ssh:${value}` };
}

function resolveEquivalenceScope(clues, options) {
  const optionExplicit = options?.executionHostRef !== undefined || options?.viaSshHostRef !== undefined;
  const optionScope = scopeOfHostRef(options?.executionHostRef ?? options?.viaSshHostRef, 'executionHostRef');
  if (!optionScope.ok) return optionScope;
  if (optionExplicit) {
    for (const clue of clues) {
      if (!isPlainObject(clue)) continue;
      const clueHost = clue.executionHostRef ?? clue.viaSshHostRef;
      if (clueHost === undefined || clueHost === null) continue;
      const clueScope = scopeOfHostRef(clueHost, 'executionHostRef');
      if (!clueScope.ok) return clueScope;
      if (clueScope.scope !== optionScope.scope) {
        return benchFailure(
          BENCH_ERROR_CODES.IDENTITY_MISMATCH,
          'equivalent device clues must stay on one execution host scope',
          { optionScope: optionScope.scope, clueScope: clueScope.scope },
          'mixed-host-scope',
        );
      }
    }
    return { ok: true, scope: optionScope.scope };
  }
  const scopes = new Set();
  for (const clue of clues) {
    if (!isPlainObject(clue)) continue;
    const clueHost = clue.executionHostRef ?? clue.viaSshHostRef;
    const clueScope = scopeOfHostRef(clueHost, 'executionHostRef');
    if (!clueScope.ok) return clueScope;
    scopes.add(clueScope.scope);
  }
  if (scopes.size > 1) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'equivalent device clues mix local and remote host peripherals',
      { scopes: [...scopes].sort() },
      'mixed-host-scope',
    );
  }
  return { ok: true, scope: scopes.size === 1 ? [...scopes][0] : 'local' };
}

function aliasForIdentity(kind, canonical) {
  switch (kind) {
    case 'usb-serial':
    case 'pnp-serial':
      return `serial:${canonical}`;
    case 'usb-mac':
      return `mac:${canonical}`;
    case 'chip-uid24':
      return `uid:${canonical}`;
    case 'ssh-host':
      return `ssh-host:${canonical}`;
    default:
      return `${kind}:${canonical}`;
  }
}

function inferClueKind(clue) {
  if (typeof clue.kind === 'string' && clue.kind.length > 0) return clue.kind;
  if (typeof clue.identitySource === 'string' && SOURCE_TO_KIND[clue.identitySource] !== undefined) {
    return SOURCE_TO_KIND[clue.identitySource];
  }
  if ('mac' in clue) return 'usb-mac';
  if ('uid' in clue || 'uid24' in clue) return 'chip-uid24';
  if ('hostRef' in clue || 'fingerprint' in clue || 'hostKeyFingerprint' in clue) return 'ssh-host';
  return null;
}

function extractClueAliases(clue, index) {
  if (!isPlainObject(clue)) {
    return unstableIdentity('equivalence clue must be an object', { index }, 'invalid-clue');
  }
  const secretFailure = forbiddenSecretFailure(clue, `clues[${index}]`);
  if (secretFailure !== null) return secretFailure;
  const aliases = [];
  if ('stableDeviceId' in clue) {
    const parsed = parseStableDeviceId(clue.stableDeviceId);
    if (!parsed.ok) return parsed;
    aliases.push(aliasForIdentity(parsed.kind, parsed.canonical));
  }
  const hasIdentityFields = ['serial', 'mac', 'uid', 'uid24', 'hostRef', 'fingerprint', 'hostKeyFingerprint']
    .some((field) => field in clue);
  if (hasIdentityFields) {
    const kind = inferClueKind(clue);
    if (kind === null) {
      if ('serial' in clue) {
        const sourceFailure = identitySourceFailure('usb-serial', clue.identitySource);
        if (sourceFailure !== null) return sourceFailure;
      }
      return unstableIdentity('serial clues require an explicit kind/identitySource', { index }, 'clue-kind-required');
    }
    if (!STABLE_ID_KINDS.includes(kind)) {
      return unstableIdentity(`clue kind ${String(kind)} is not supported`, { index, kind }, 'stable-id-kind-unknown');
    }
    let source = clue.identitySource;
    if (source === undefined || source === null) {
      if (kind === 'usb-mac') source = IDENTITY_SOURCE.USB_MAC;
      else if (kind === 'chip-uid24') source = IDENTITY_SOURCE.CHIP_UID24;
      else if (kind === 'ssh-host') source = IDENTITY_SOURCE.SSH_CONFIGURED_HOST_KEY;
    }
    const normalized = normalizeIdentityForKind(kind, clue, source);
    if (!normalized.ok) return normalized;
    const alias = aliasForIdentity(kind, normalized.canonical);
    if (!aliases.includes(alias)) aliases.push(alias);
  }
  const containerRaw = clue.containerId ?? clue.container;
  if (containerRaw !== undefined) {
    const container = normalizeContainerId(containerRaw);
    if (container === null) {
      return unstableIdentity('containerId must be a GUID (with or without braces)', { index }, 'invalid-container-id');
    }
    aliases.push(`container:${container}`);
  }
  const pnpParentRaw = clue.pnpParent ?? clue.parentInstance ?? clue.pnpParentInstance;
  if (pnpParentRaw !== undefined) {
    const parent = normalizePnpParent(pnpParentRaw);
    if (parent === null) {
      return unstableIdentity('pnpParent must be a non-empty parent instance segment', { index }, 'invalid-pnp-parent');
    }
    aliases.push(`pnp-parent:${parent}`);
  }
  if (aliases.length === 0) {
    return unstableIdentity('clue carries no equalizable alias (serial/mac/uid/containerId/pnpParent/ssh-host)', { index }, 'clue-has-no-alias');
  }
  return { ok: true, aliases };
}

/**
 * 从一个物理单元的多个接口线索生成确定性等价键集合与主所有权键。
 *
 * 线索可包含：`stableDeviceId`、`serial/mac/uid24/hostRef+fingerprint`（带 identitySource）、
 * `containerId`、`pnpParent`，以及可选的 `executionHostRef`（远端 SSH 主机外设归属）。
 * 同一组线索与顺序无关；不同物理单元得到不同键。整个等价组作用域隔离在本机/指定远端主机。
 */
export function equivalenceKeys(clues, options = {}) {
  if (!Array.isArray(clues) || clues.length === 0) {
    return unstableIdentity('equivalenceKeys requires at least one interface clue', {}, 'clues-required');
  }
  const scopeResult = resolveEquivalenceScope(clues, options);
  if (!scopeResult.ok) return scopeResult;
  const aliasSet = new Set();
  for (let index = 0; index < clues.length; index += 1) {
    const aliases = extractClueAliases(clues[index], index);
    if (!aliases.ok) return aliases;
    for (const alias of aliases.aliases) aliasSet.add(alias);
  }
  if (aliasSet.size === 0) {
    return unstableIdentity('no comparable alias was produced from clues', {}, 'clues-no-alias');
  }
  const scopedKeys = [...aliasSet]
    .map((alias) => `${EQUIVALENCE_KEY_PREFIX}:${scopeResult.scope}:${alias}`)
    .sort();
  const ownershipDigest = sha256Hex(`${OWNERSHIP_KEY_DOMAIN}\n${scopeResult.scope}\n${scopedKeys.join('\n')}`);
  const ownershipKey = `${OWNERSHIP_KEY_PREFIX}:${ownershipDigest.slice(0, OWNERSHIP_KEY_HEX_LENGTH)}`;
  return {
    ok: true,
    scope: scopeResult.scope,
    keys: Object.freeze(scopedKeys),
    canonicalKey: ownershipKey,
    ownershipKey,
  };
}

/** 主所有权键（与 equivalenceKeys 同源、顺序无关）；失败返回结构化冲突。 */
export function canonicalOwnershipKey(clues, options = {}) {
  const result = equivalenceKeys(clues, options);
  if (!result.ok) return result;
  return {
    ok: true,
    scope: result.scope,
    keys: result.keys,
    ownershipKey: result.ownershipKey,
    canonicalKey: result.canonicalKey,
  };
}

function asEquivalenceSide(value, options) {
  if (Array.isArray(value)) return equivalenceKeys(value, options);
  if (isPlainObject(value)) {
    if (value.ok === false && typeof value.code === 'string') return value;
    if (Array.isArray(value.keys)) return value;
    if (Array.isArray(value.clues)) return equivalenceKeys(value.clues, value.options ?? options);
  }
  return unstableIdentity('equivalence side must be clues or an equivalenceKeys result', {}, 'equivalence-side-invalid');
}

/**
 * 跨项目等价组冲突判定：任一等价别名重叠且项目不同 → bench/device-already-bound；
 * 同项目不同 bench 重叠 → bench/binding-conflict；不同执行主机作用域永不混同。
 *
 * `existing` / `candidate` 接受 clues 数组、`{ clues }` 或 `equivalenceKeys` 结果。
 */
export function ownershipConflictVerdict({
  existing = null,
  candidate = null,
  existingProjectKey,
  candidateProjectKey,
  existingBenchId = null,
  candidateBenchId = null,
  options = {},
} = {}) {
  const existingProjectFailure = benchProjectKeyFailure(existingProjectKey);
  if (existingProjectFailure !== null) return existingProjectFailure;
  const candidateProjectFailure = benchProjectKeyFailure(candidateProjectKey);
  if (candidateProjectFailure !== null) return candidateProjectFailure;
  const left = asEquivalenceSide(existing, options);
  if (!left.ok) return left;
  const right = asEquivalenceSide(candidate, options);
  if (!right.ok) return right;
  if (left.scope !== right.scope) {
    return {
      ok: true,
      overlap: false,
      sameScope: false,
      sharedKeys: Object.freeze([]),
      existingScope: left.scope,
      candidateScope: right.scope,
    };
  }
  const rightSet = new Set(right.keys);
  const sharedKeys = left.keys.filter((key) => rightSet.has(key));
  if (sharedKeys.length === 0) {
    return { ok: true, overlap: false, sameScope: true, sharedKeys: Object.freeze([]) };
  }
  if (existingProjectKey !== candidateProjectKey) {
    return benchFailure(
      BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND,
      'an equivalent physical device alias is already bound to another project',
      {
        existingProjectKey,
        candidateProjectKey,
        existingBenchId,
        candidateBenchId,
        scope: left.scope,
        sharedKeys,
      },
      'device-already-bound',
    );
  }
  if (existingBenchId !== null && candidateBenchId !== null && existingBenchId !== candidateBenchId) {
    return benchFailure(
      BENCH_ERROR_CODES.BINDING_CONFLICT,
      'an equivalent physical device alias is already bound to another bench in this project',
      {
        projectKey: existingProjectKey,
        existingBenchId,
        candidateBenchId,
        scope: left.scope,
        sharedKeys,
      },
      'equivalent-device-bound-elsewhere',
    );
  }
  return {
    ok: true,
    overlap: true,
    sameScope: true,
    sharedKeys: Object.freeze(sharedKeys),
    existingProjectKey,
    candidateProjectKey,
    existingBenchId,
    candidateBenchId,
  };
}
