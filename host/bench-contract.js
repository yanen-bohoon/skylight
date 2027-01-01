/**
 * 明窗目标板卡发现与四通道统一闭环 P1：L0 纯契约（无 I/O、无适配器、无 Node 内建）。
 *
 * 这一份只定义可执行常量、封闭枚举、schema 校验与结构化冲突码：
 * - 可绑定通道角色（probe / serial / power / logic / ssh）与不可绑定通道（debug / rtt）；
 * - benchId / targetId / stableDeviceId 的形状规则与大小写语义；
 * - 身份来源枚举（可信 / 候选 / 禁止）与绑定记录、bench 记录校验；
 * - 通道能力卡片纯模型、RTT 派生规则、SSH 在线状态派生规则；
 * - 自动发现清单项状态与「静态工具目录 / 动态设备清单」分离常量；
 * - revision 比较、benchId 碰撞、重复 target 与占用判定。
 *
 * 该模块只依赖自身；`bench-identity.js` 在其上实现稳定 ID 生成、等价组与 benchId 哈希。
 */

import { projectKeyProblem } from './project-scope.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasControlChars = (value) => /[\u0000-\u001f\u007f]/u.test(value);

export const BENCH_CONTRACT_VERSION = 1;
export const BENCH_STATE_VERSION = 1;

/* ─────────────────────────── 稳定冲突码 ─────────────────────────── */

/**
 * 结构化冲突码（封闭集合）。
 *
 * 前 13 项是 P1 验收矩阵要求的主冲突码；其后是 item345 补充（SSH / RTT / 凭据引用）
 * 与纯 schema 校验需要的稳定补充码。码值一经发布不得改写。
 */
export const BENCH_ERROR_CODES = Object.freeze({
  UNSTABLE_DEVICE_ID: 'bench/unstable-device-id',
  DUPLICATE_TARGET: 'bench/duplicate-target',
  DUPLICATE_BINDING: 'bench/duplicate-binding',
  BINDING_CONFLICT: 'bench/binding-conflict',
  DEVICE_ALREADY_BOUND: 'bench/device-already-bound',
  DEVICE_AMBIGUOUS: 'bench/device-ambiguous',
  IDENTITY_MISMATCH: 'bench/identity-mismatch',
  DEVICE_IN_USE: 'bench/device-in-use',
  TARGET_UNVERIFIED: 'bench/target-unverified',
  SCOPE_REQUIRED: 'bench/scope-required',
  TARGET_PROFILE_UNSUPPORTED: 'bench/target-profile-unsupported',
  ID_COLLISION: 'bench/id-collision',
  REVISION_CONFLICT: 'bench/revision-conflict',
  // item345 补充：SSH 与派生 RTT 能力、私钥/口令拒绝、schema 补充码。
  UNSUPPORTED_BINDING_ROLE: 'bench/unsupported-binding-role',
  RTT_NOT_BINDABLE: 'bench/rtt-not-bindable',
  SECRET_FIELD_FORBIDDEN: 'bench/secret-field-forbidden',
  INVALID_BINDING: 'bench/invalid-binding',
  INVALID_BENCH: 'bench/invalid-bench',
  INVALID_CREDENTIAL_REF: 'bench/invalid-credential-ref',
});

export const BENCH_CONFLICT_CODES = Object.freeze(Object.values(BENCH_ERROR_CODES));

/** 结构化失败结果：所有校验/判定函数失败时返回同一形状。 */
export function benchFailure(code, message, details = {}, reason = null) {
  const resolvedReason = reason ?? (typeof details?.reason === 'string' ? details.reason : null);
  return Object.freeze({
    ok: false,
    code,
    reason: resolvedReason,
    message,
    details: Object.freeze({ ...details }),
  });
}

/* ─────────────────────────── 通道与角色 ─────────────────────────── */

/** 通道键（bench_list / 通道卡片视图）：RTT 是 debug 的派生能力，不是 bindable 角色。 */
export const CHANNEL_KEYS = Object.freeze(['serial', 'debug', 'rtt', 'ssh', 'logic', 'power']);

/** 可持久绑定到台架的物理/远程通道角色。 */
export const BINDABLE_CHANNEL_ROLES = Object.freeze(['probe', 'serial', 'power', 'logic', 'ssh']);

/** 只作为派生能力存在、不得出现在 bindings 里的角色。 */
export const NON_BINDABLE_CHANNEL_ROLES = Object.freeze(['debug', 'rtt']);

/** 稳定设备 ID 中允许出现的角色（target 仅用于目标物理等价，不是 bindable role）。 */
export const STABLE_ID_ROLES = Object.freeze([...BINDABLE_CHANNEL_ROLES, 'target']);

export const STABLE_DEVICE_ID_PREFIX = 'bench-v1';

/**
 * 类型化稳定设备 ID 的 kind 与大小写规则。
 *
 * - `usb-serial`：USB 描述符序列号，大小写敏感，保留原始大小写；
 * - `pnp-serial`：经 Host 校验的 PnP 序列号，PnP 实例大小写不敏感，统一大写；
 * - `usb-mac`：MAC 大小写不敏感，统一为大写冒号六段；
 * - `chip-uid24`：96-bit 芯片 UID 十六进制大小写不敏感，统一小写；
 * - `ssh-host`：hostRef 小写 + 主机密钥指纹 base64url（指纹载荷大小写敏感）。
 */
export const STABLE_ID_KINDS = Object.freeze([
  'usb-serial',
  'pnp-serial',
  'usb-mac',
  'chip-uid24',
  'ssh-host',
]);

export const STABLE_ID_CASE_RULES = Object.freeze({
  'usb-serial': 'case-sensitive',
  'pnp-serial': 'case-insensitive-uppercase',
  'usb-mac': 'case-insensitive-uppercase',
  'chip-uid24': 'case-insensitive-lowercase',
  'ssh-host': 'host-ref-lowercase-fingerprint-preserved',
});

export const ROLE_ALLOWED_STABLE_ID_KINDS = Object.freeze({
  probe: Object.freeze(['usb-serial', 'pnp-serial', 'usb-mac']),
  serial: Object.freeze(['usb-serial', 'pnp-serial', 'usb-mac']),
  power: Object.freeze(['usb-serial', 'pnp-serial', 'usb-mac']),
  logic: Object.freeze(['usb-serial', 'pnp-serial', 'usb-mac']),
  ssh: Object.freeze(['ssh-host']),
  target: Object.freeze(['usb-mac', 'chip-uid24', 'usb-serial', 'pnp-serial']),
});

/**
 * 角色校验：
 * - binding.role === 'rtt' 一律返回 bench/rtt-not-bindable（不生成独立稳定 ID）；
 * - debug 或未知角色返回 bench/unsupported-binding-role。
 */
export function bindableRoleProblem(role) {
  if (role === 'rtt') {
    return benchFailure(
      BENCH_ERROR_CODES.RTT_NOT_BINDABLE,
      'RTT is a derived debug capability and cannot be bound as a physical channel',
      { role },
      'rtt-not-bindable',
    );
  }
  if (!BINDABLE_CHANNEL_ROLES.includes(role)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE,
      `role ${String(role)} is not a bindable bench channel`,
      { role, allowed: BINDABLE_CHANNEL_ROLES },
      'unsupported-binding-role',
    );
  }
  return null;
}

/* ─────────────────────────── 身份来源枚举 ─────────────────────────── */

export const IDENTITY_SOURCE = Object.freeze({
  USB_DESCRIPTOR_SERIAL: 'usb-descriptor-serial',
  PNP_SERIAL_VERIFIED: 'pnp-serial-verified',
  USB_MAC: 'usb-mac',
  CHIP_UID24: 'chip-uid24',
  EMK_PNP_SERIAL: 'emk-pnp-serial',
  SSH_CONFIGURED_HOST_KEY: 'ssh-configured-host-key',
});

/** 只允许 Host 枚举层写入的可信来源（接收方只接受此封闭集合）。 */
export const TRUSTED_IDENTITY_SOURCES = Object.freeze(Object.values(IDENTITY_SOURCE));

/** mDNS / DNS / 局域网扫描候选：不可信，只能标 candidate/unverified。 */
export const CANDIDATE_ONLY_IDENTITY_SOURCES = Object.freeze([
  'mdns-discovery',
  'dns-discovery',
  'lan-scan',
]);

/** 位置型、路径型、标签型回退：一律禁止进入稳定 ID / 绑定。 */
export const FORBIDDEN_IDENTITY_SOURCES = Object.freeze([
  'pnp-instance',
  'path',
  'label',
  'adapter-fallback',
  'emk-path-fallback',
  'emk850-path-fallback',
  'com-path',
  'device-path',
  'interface-path',
]);

export const KIND_ALLOWED_IDENTITY_SOURCES = Object.freeze({
  'usb-serial': Object.freeze(['usb-descriptor-serial']),
  'pnp-serial': Object.freeze(['pnp-serial-verified', 'emk-pnp-serial']),
  'usb-mac': Object.freeze(['usb-mac']),
  'chip-uid24': Object.freeze(['chip-uid24']),
  'ssh-host': Object.freeze(['ssh-configured-host-key']),
});

export const isTrustedIdentitySource = (source) => TRUSTED_IDENTITY_SOURCES.includes(source);
export const isCandidateOnlyIdentitySource = (source) => CANDIDATE_ONLY_IDENTITY_SOURCES.includes(source);
export const isForbiddenIdentitySource = (source) => FORBIDDEN_IDENTITY_SOURCES.includes(source);

/**
 * 校验 identitySource 是否在允许集合内且与 kind 匹配。
 * 客户端自报的来源不受信任：不在封闭枚举内、属于禁止/候选来源、或与 kind 错配都拒绝。
 */
export function identitySourceFailure(kind, source) {
  if (source === null || source === undefined || source === '') {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'stable device identity requires a host-recorded identitySource',
      { kind, source: null },
      'identity-source-required',
    );
  }
  if (typeof source !== 'string') {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'identitySource must be a string from the closed host enum',
      { kind, source },
      'identity-source-invalid',
    );
  }
  if (FORBIDDEN_IDENTITY_SOURCES.includes(source)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `identitySource ${source} is positional/fallback and cannot prove device identity`,
      { kind, source },
      'identity-source-forbidden',
    );
  }
  if (CANDIDATE_ONLY_IDENTITY_SOURCES.includes(source)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `identitySource ${source} is discovery-only and is untrusted for binding`,
      { kind, source },
      'identity-source-untrusted-candidate',
    );
  }
  if (!TRUSTED_IDENTITY_SOURCES.includes(source)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `identitySource ${source} is not in the closed host enum`,
      { kind, source },
      'identity-source-unknown',
    );
  }
  if (!STABLE_ID_KINDS.includes(kind)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `stable device kind ${String(kind)} is not supported`,
      { kind, source },
      'stable-id-kind-unknown',
    );
  }
  if (!KIND_ALLOWED_IDENTITY_SOURCES[kind].includes(source)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `identitySource ${source} does not match stable device kind ${kind}`,
      { kind, source, allowed: KIND_ALLOWED_IDENTITY_SOURCES[kind] },
      'identity-source-kind-mismatch',
    );
  }
  return null;
}

/* ─────────────────────────── 稳定 ID 形状与归一化辅助 ─────────────────────────── */

export const STABLE_DEVICE_ID_PATTERN = /^bench-v1:([a-z0-9-]+):([a-z0-9-]+):(.+)$/;
export const USB_SERIAL_CANONICAL_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const PNP_SERIAL_CANONICAL_PATTERN = /^[A-Z0-9._:-]{1,128}$/;
export const USB_MAC_CANONICAL_PATTERN = /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/;
export const CHIP_UID24_CANONICAL_PATTERN = /^[0-9a-f]{24}$/;
export const SSH_HOST_CANONICAL_PATTERN = /^[a-z][a-z0-9-]{0,63}:sha256-[A-Za-z0-9_-]{43}$/;
export const HOST_REF_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const FINGERPRINT_INPUT_PATTERN = /^SHA256:([A-Za-z0-9+/]{43})={0,2}$/iu;

const LOCATOR_OR_PATH_PATTERNS = Object.freeze([
  /^COM\d+$/i,
  /^\\\\[.?]\\/,
  /^\\\\/,
  /\/dev\//i,
  /(?:^|[\\/])COM\d+(?:\.|$|[\\/])/i,
  /usb[#\\/]/i,
  /(?:^|[#\\])vid_[0-9a-f]{4}&pid_[0-9a-f]{4}/i,
  /^emk850[\\/]/i,
]);

/** 拒绝 COM 号/路径、设备或接口路径、位置型 PnP 实例与 EMK850 路径回退。 */
export function isLocatorOrPathLike(value) {
  if (typeof value !== 'string') return true;
  if (value.length === 0) return true;
  if (value !== value.trim()) return true;
  if (hasControlChars(value)) return true;
  if (value.includes('/') || value.includes('\\')) return true;
  return LOCATOR_OR_PATH_PATTERNS.some((pattern) => pattern.test(value));
}

/** 归一化 MAC：接受冒号/连字符/12 位连续十六进制，输出大写冒号六段；非法返回 null。 */
export function normalizeMacAddress(value) {
  if (typeof value !== 'string' || value !== value.trim() || hasControlChars(value)) return null;
  if (isLocatorOrPathLike(value)) return null;
  const compact = value.replace(/[:-]/gu, '');
  if (!/^[0-9A-Fa-f]{12}$/u.test(compact)) return null;
  const upper = compact.toUpperCase();
  return upper.match(/../gu).join(':');
}

/** 归一化 24-hex UID（小写）；可选前缀 `stm32u5a5:` / `chip-uid24:`。 */
export function normalizeChipUid24(value) {
  if (typeof value !== 'string' || value !== value.trim() || hasControlChars(value)) return null;
  if (isLocatorOrPathLike(value)) return null;
  const lowered = value.toLowerCase();
  const token = lowered.startsWith('stm32u5a5:')
    ? lowered.slice('stm32u5a5:'.length)
    : lowered.startsWith('chip-uid24:')
      ? lowered.slice('chip-uid24:'.length)
      : lowered;
  return /^[0-9a-f]{24}$/u.test(token) ? token : null;
}

/**
 * 归一化 SSH 主机密钥指纹为稳定 token：`sha256-<43 base64url>`。
 * 输入接受 `SHA256:<43 base64>`（前缀大小写不敏感）；载荷大小写敏感。
 */
export function normalizeSshFingerprintToken(value) {
  if (typeof value !== 'string') return null;
  const match = FINGERPRINT_INPUT_PATTERN.exec(value);
  if (match === null) return null;
  const base64 = match[1];
  // 只在真正解码长度上做纯文本校验：43 个 base64 字符表示 32 字节（去掉填充）。
  const url = base64.replace(/\+/gu, '-').replace(/\//gu, '_');
  return `sha256-${url}`;
}

/** 校验已规范化的 stableDeviceId canonical 段；不合法返回原因字符串。 */
export function stableCanonicalProblem(kind, canonical) {
  if (typeof canonical !== 'string' || canonical.length === 0) return 'canonical-required';
  switch (kind) {
    case 'usb-serial':
      if (isLocatorOrPathLike(canonical)) return 'locator-or-path';
      return USB_SERIAL_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-usb-serial';
    case 'pnp-serial':
      if (isLocatorOrPathLike(canonical)) return 'locator-or-path';
      return PNP_SERIAL_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-pnp-serial';
    case 'usb-mac':
      return USB_MAC_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-mac';
    case 'chip-uid24':
      return CHIP_UID24_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-uid24';
    case 'ssh-host':
      return SSH_HOST_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-ssh-host';
    default:
      return 'unknown-kind';
  }
}

/** 解析类型化 v1 稳定设备 ID；非法返回 bench/unstable-device-id。 */
export function parseStableDeviceId(value) {
  if (typeof value !== 'string' || value.length === 0 || isLocatorOrPathLike(value)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'stableDeviceId must be a typed bench-v1 identity',
      { value },
      'stable-id-malformed',
    );
  }
  const match = STABLE_DEVICE_ID_PATTERN.exec(value);
  if (match === null) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'stableDeviceId must match bench-v1:<role>:<kind>:<canonical>',
      { value },
      'stable-id-malformed',
    );
  }
  const [, role, kind, canonical] = match;
  if (!STABLE_ID_ROLES.includes(role)) {
    if (role === 'rtt') {
      return benchFailure(
        BENCH_ERROR_CODES.RTT_NOT_BINDABLE,
        'RTT cannot have a stable device identity',
        { value, role },
        'rtt-not-bindable',
      );
    }
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `stableDeviceId role ${role} is not allowed`,
      { value, role },
      'stable-id-role-unknown',
    );
  }
  if (!STABLE_ID_KINDS.includes(kind)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `stableDeviceId kind ${kind} is not allowed`,
      { value, kind },
      'stable-id-kind-unknown',
    );
  }
  const canonicalProblem = stableCanonicalProblem(kind, canonical);
  if (canonicalProblem !== null) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `stableDeviceId canonical segment is invalid (${canonicalProblem})`,
      { value, kind, canonical, canonicalProblem },
      canonicalProblem,
    );
  }
  return {
    ok: true,
    stableDeviceId: value,
    role,
    kind,
    canonical,
    caseRule: STABLE_ID_CASE_RULES[kind],
  };
}

/* ─────────────────────────── targetId / profileRef ─────────────────────────── */

/** P1 只允许两个具名目标 profile；arm-cortex-m 等通用 profile 禁止进入 bench 绑定/resolve。 */
export const TARGET_PROFILES = Object.freeze(['esp32s3', 'stm32u5a5']);
export const UNSUPPORTED_TARGET_PROFILES = Object.freeze(['arm-cortex-m']);
export const TARGET_PROFILE_FORMATS = Object.freeze({
  esp32s3: Object.freeze({
    profileRef: 'esp32s3',
    idKind: 'mac',
    caseRule: 'uppercase-colon',
    pattern: '^esp32s3:[0-9A-F]{2}(?::[0-9A-F]{2}){5}$',
  }),
  stm32u5a5: Object.freeze({
    profileRef: 'stm32u5a5',
    idKind: 'uid24',
    caseRule: 'lowercase-hex',
    pattern: '^stm32u5a5:[0-9a-f]{24}$',
  }),
});
export const TARGET_ID_PATTERN = /^(esp32s3|stm32u5a5):(.+)$/;

export function targetProfileFailure(profileRef) {
  if (typeof profileRef !== 'string' || !TARGET_PROFILES.includes(profileRef)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_PROFILE_UNSUPPORTED,
      `target profile ${String(profileRef)} is not supported for bench binding`,
      { profileRef: profileRef ?? null, supported: TARGET_PROFILES },
      'target-profile-unsupported',
    );
  }
  return null;
}

/**
 * 归一化 targetId（复用既有 deviceRef 形态）：
 * - `esp32s3:<大写 MAC>`；
 * - `stm32u5a5:<24-hex 小写>`。
 * 未确认/非法身份返回 bench/target-unverified；通用/未知 profile 前缀返回 bench/target-profile-unsupported。
 */
export function normalizeTargetId(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim() || hasControlChars(value)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'targetId must be a confirmed non-empty string',
      { targetId: value ?? null },
      'target-id-required',
    );
  }
  if (value.includes('/') || value.includes('\\') || isLocatorOrPathLike(value)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'targetId must be a logical identity, not a transport locator',
      { targetId: value },
      'target-id-locator-like',
    );
  }
  const colon = value.indexOf(':');
  if (colon <= 0) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'targetId must be <profileRef>:<identity>',
      { targetId: value },
      'target-id-malformed',
    );
  }
  const prefix = value.slice(0, colon).toLowerCase();
  const token = value.slice(colon + 1);
  if (!TARGET_PROFILES.includes(prefix)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_PROFILE_UNSUPPORTED,
      `target profile ${prefix} is not supported for bench binding`,
      { targetId: value, profileRef: prefix, supported: TARGET_PROFILES },
      'target-profile-unsupported',
    );
  }
  if (prefix === 'esp32s3') {
    const mac = normalizeMacAddress(token);
    if (mac === null) {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        'esp32s3 targetId requires a full MAC address',
        { targetId: value },
        'invalid-target-mac',
      );
    }
    return {
      ok: true,
      profileRef: 'esp32s3',
      idKind: 'mac',
      targetId: `esp32s3:${mac}`,
      canonical: `esp32s3:${mac}`,
    };
  }
  const uid = token.toLowerCase();
  if (!/^[0-9a-f]{24}$/u.test(uid)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'stm32u5a5 targetId requires a 24-hex UID',
      { targetId: value },
      'invalid-target-uid24',
    );
  }
  return {
    ok: true,
    profileRef: 'stm32u5a5',
    idKind: 'uid24',
    targetId: `stm32u5a5:${uid}`,
    canonical: `stm32u5a5:${uid}`,
  };
}

/* ─────────────────────────── benchId 输入常量 ─────────────────────────── */

export const BENCH_ID_DOMAIN = 'skylight-bench-v1';
export const BENCH_ID_INPUT_VERSION = 1;
export const BENCH_ID_PATTERN = /^bench-[0-9a-f]{32}$/;
export const BENCH_ID_HEX_LENGTH = 32;
export const BENCH_ID_MIN_BITS = 128;

export const BENCH_ID_FIELDS = Object.freeze([
  'domain',
  'version',
  'projectKey',
  'targetId',
  'roleSet',
]);

/* ─────────────────────────── 绑定记录 schema ─────────────────────────── */

export const BINDING_FIELDS = Object.freeze([
  'role',
  'stableDeviceId',
  'identitySource',
  'deviceRef',
  'probeRef',
  'credentialRef',
  'hostRef',
  'hostKeyFingerprint',
  'fingerprint',
  'vendorId',
  'productId',
]);

export const BINDING_REQUIRED_FIELDS = Object.freeze(['role', 'stableDeviceId', 'identitySource']);
export const FORBIDDEN_SECRET_FIELDS = Object.freeze([
  'privateKey',
  'privateKeyPem',
  'password',
  'passphrase',
]);
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const OPAQUE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const FORBIDDEN_SECRET_KEYS = new Set(
  FORBIDDEN_SECRET_FIELDS.map((field) => field.toLowerCase().replace(/[-_]/gu, '')),
);

/**
 * 递归拒绝私钥/口令字段与私钥块值；SSH 绑定只允许 credentialRef 字符串引用。
 * 返回 bench/secret-field-forbidden 或 null。
 */
export function forbiddenSecretFailure(value, path = 'record', seen = new Set()) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (value.includes('PRIVATE KEY-----') && value.includes('-----BEGIN')) {
      return benchFailure(
        BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
        'binding/bench records must not contain private key material',
        { path },
        'secret-field-forbidden',
      );
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const nested = forbiddenSecretFailure(value[index], `${path}[${index}]`, seen);
      if (nested !== null) return nested;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase().replace(/[-_]/gu, '');
    if (FORBIDDEN_SECRET_KEYS.has(normalizedKey)) {
      return benchFailure(
        BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
        `field ${key} is forbidden; persist only credentialRef string references`,
        { path: `${path}.${key}`, field: key },
        'secret-field-forbidden',
      );
    }
    const nested = forbiddenSecretFailure(item, `${path}.${key}`, seen);
    if (nested !== null) return nested;
  }
  return null;
}

function normalizeVidPid(vendorValue, productValue, label) {
  const values = [vendorValue, productValue];
  if (values.every((item) => item === undefined || item === null)) return { ok: true, vidPid: null };
  const tokens = [];
  for (const item of values) {
    if (item === undefined || item === null) return { ok: false, label, reason: 'vid-pid-pair-required' };
    if (typeof item !== 'string') return { ok: false, label, reason: 'vid-pid-string-required' };
    const text = item.trim().toUpperCase().replace(/^0X/u, '');
    if (!/^[0-9A-F]{4}$/u.test(text)) return { ok: false, label, reason: 'vid-pid-invalid' };
    tokens.push(text);
  }
  return { ok: true, vidPid: `${tokens[0]}:${tokens[1]}` };
}

function parseSshCanonical(canonical) {
  const colon = canonical.indexOf(':');
  if (colon <= 0) return null;
  return { hostRef: canonical.slice(0, colon), fingerprintToken: canonical.slice(colon + 1) };
}

/**
 * 校验一条 Binding 记录。
 *
 * 角色/字段一致性：
 * - rtt 角色一律 bench/rtt-not-bindable；debug/未知角色 bench/unsupported-binding-role；
 * - serial 等非 probe 角色带 probeRef → bench/binding-conflict；
 * - role 与 stableDeviceId 内嵌角色/kind 不匹配 → bench/identity-mismatch；
 * - SSH 角色要求 hostRef 与主机密钥指纹证据且与 stableDeviceId 一致，禁止私钥/口令字段；
 * - credentialRef 只能是受限字符串引用。
 */
export function validateBinding(record) {
  if (!isPlainObject(record)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'binding must be an object', {}, 'invalid-binding');
  }
  const secretFailure = forbiddenSecretFailure(record, 'binding');
  if (secretFailure !== null) return secretFailure;
  if (!('role' in record)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'binding.role is required', {}, 'role-required');
  }
  const roleFailure = bindableRoleProblem(record.role);
  if (roleFailure !== null) return roleFailure;
  for (const key of Object.keys(record)) {
    if (!BINDING_FIELDS.includes(key)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        `binding has unknown field ${key}`,
        { field: key },
        'unknown-binding-field',
      );
    }
  }
  for (const field of BINDING_REQUIRED_FIELDS) {
    if (field === 'identitySource') continue; // 缺失由 identitySourceFailure 统一返回 bench/unstable-device-id
    if (!(field in record)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        `binding is missing ${field}`,
        { field },
        'binding-field-required',
      );
    }
  }
  if (typeof record.stableDeviceId !== 'string') {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'binding.stableDeviceId must be a string',
      { field: 'stableDeviceId' },
      'stable-id-malformed',
    );
  }
  const parsed = parseStableDeviceId(record.stableDeviceId);
  if (!parsed.ok) return parsed;
  if (parsed.role !== record.role) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `binding role ${record.role} does not match stableDeviceId role ${parsed.role}`,
      { role: record.role, stableRole: parsed.role, stableDeviceId: record.stableDeviceId },
      'stable-id-role-mismatch',
    );
  }
  if (!ROLE_ALLOWED_STABLE_ID_KINDS[record.role].includes(parsed.kind)) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `role ${record.role} cannot bind stable device kind ${parsed.kind}`,
      { role: record.role, kind: parsed.kind, allowed: ROLE_ALLOWED_STABLE_ID_KINDS[record.role] },
      'role-kind-mismatch',
    );
  }
  const sourceFailure = identitySourceFailure(parsed.kind, record.identitySource);
  if (sourceFailure !== null) {
    return sourceFailure;
  }

  if ('probeRef' in record) {
    if (record.role !== 'probe') {
      return benchFailure(
        BENCH_ERROR_CODES.BINDING_CONFLICT,
        `role ${record.role} must not carry probeRef`,
        { role: record.role, field: 'probeRef' },
        'probe-ref-not-allowed-for-role',
      );
    }
    if (typeof record.probeRef !== 'string' || !OPAQUE_REF_PATTERN.test(record.probeRef)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        'probeRef must be an opaque identifier',
        { field: 'probeRef' },
        'probe-ref-invalid',
      );
    }
  }

  if ('deviceRef' in record) {
    const target = normalizeTargetId(record.deviceRef);
    if (!target.ok) return target;
  }

  if ('vendorId' in record || 'productId' in record) {
    const aux = normalizeVidPid(record.vendorId, record.productId, 'binding');
    if (!aux.ok) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        'vendorId/productId must be 4-hex strings in pairs (auxiliary evidence only)',
        { field: aux.label, reason: aux.reason },
        aux.reason,
      );
    }
  }

  if ('credentialRef' in record) {
    if (typeof record.credentialRef !== 'string' || !CREDENTIAL_REF_PATTERN.test(record.credentialRef)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_CREDENTIAL_REF,
        'credentialRef must be an opaque string reference, never key/password material',
        { field: 'credentialRef' },
        'credential-ref-invalid',
      );
    }
  }

  if (record.role === 'ssh') {
    if (parsed.kind !== 'ssh-host') {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'ssh role requires an ssh-host stableDeviceId',
        { role: record.role, kind: parsed.kind },
        'role-kind-mismatch',
      );
    }
    const canonical = parseSshCanonical(parsed.canonical);
    if (canonical === null) {
      return benchFailure(
        BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
        'ssh-host stableDeviceId canonical segment is malformed',
        { stableDeviceId: record.stableDeviceId },
        'invalid-ssh-host',
      );
    }
    if (typeof record.hostRef !== 'string' || !HOST_REF_PATTERN.test(record.hostRef)) {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        'ssh binding requires a configured hostRef (+ host key fingerprint evidence)',
        { field: 'hostRef' },
        'ssh-host-ref-required',
      );
    }
    if (record.hostRef !== canonical.hostRef) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'ssh binding hostRef does not match stableDeviceId',
        { expected: canonical.hostRef, actual: record.hostRef },
        'ssh-host-ref-mismatch',
      );
    }
    const hasHostKeyFingerprint = 'hostKeyFingerprint' in record
      && record.hostKeyFingerprint !== null && record.hostKeyFingerprint !== undefined;
    const hasFingerprint = 'fingerprint' in record
      && record.fingerprint !== null && record.fingerprint !== undefined;
    if (!hasHostKeyFingerprint && !hasFingerprint) {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        'ssh binding requires a verified host key fingerprint',
        { field: 'hostKeyFingerprint' },
        'ssh-fingerprint-required',
      );
    }
    const tokens = [];
    for (const field of ['hostKeyFingerprint', 'fingerprint']) {
      if (!(field in record) || record[field] === undefined || record[field] === null) continue;
      const token = normalizeSshFingerprintToken(record[field]);
      if (token === null) {
        return benchFailure(
          BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
          'ssh host key fingerprint must be a SHA256:<43 base64> fingerprint',
          { field },
          'ssh-fingerprint-invalid',
        );
      }
      tokens.push(token);
    }
    if (tokens.some((token) => token !== tokens[0])) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'hostKeyFingerprint and fingerprint disagree',
        { field: 'fingerprint' },
        'ssh-fingerprint-mismatch',
      );
    }
    if (tokens[0] !== canonical.fingerprintToken) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'ssh host key fingerprint does not match stableDeviceId',
        { expected: canonical.fingerprintToken, actual: tokens[0] },
        'ssh-fingerprint-mismatch',
      );
    }
  } else {
    for (const field of ['hostRef', 'hostKeyFingerprint', 'fingerprint']) {
      if (field in record) {
        return benchFailure(
          BENCH_ERROR_CODES.BINDING_CONFLICT,
          `role ${record.role} must not carry ${field}`,
          { role: record.role, field },
          'field-not-allowed-for-role',
        );
      }
    }
  }

  return { ok: true, binding: record, parsedStableId: parsed };
}

/** 校验 bindings 数组：每项合法，且 role 唯一、stableDeviceId 不重复。 */
export function validateBindings(bindings) {
  if (!Array.isArray(bindings)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'bindings must be an array', {}, 'bindings-not-array');
  }
  const roles = new Set();
  const ids = new Set();
  for (const binding of bindings) {
    const result = validateBinding(binding);
    if (!result.ok) return result;
    if (roles.has(binding.role)) {
      return benchFailure(
        BENCH_ERROR_CODES.DUPLICATE_BINDING,
        `binding role ${binding.role} appears more than once`,
        { role: binding.role },
        'duplicate-binding-role',
      );
    }
    if (ids.has(binding.stableDeviceId)) {
      return benchFailure(
        BENCH_ERROR_CODES.DUPLICATE_BINDING,
        `stableDeviceId ${binding.stableDeviceId} appears more than once`,
        { stableDeviceId: binding.stableDeviceId },
        'duplicate-stable-device-id',
      );
    }
    roles.add(binding.role);
    ids.add(binding.stableDeviceId);
  }
  return { ok: true, bindings };
}

/* ─────────────────────────── bench 记录 schema ─────────────────────────── */

export const BENCH_RECORD_FIELDS = Object.freeze([
  'benchId',
  'projectKey',
  'targetId',
  'alias',
  'profileRef',
  'bindings',
  'bindingRevision',
]);

export function benchProjectKeyFailure(projectKey) {
  if (typeof projectKey !== 'string') {
    return benchFailure(BENCH_ERROR_CODES.SCOPE_REQUIRED, 'projectKey is required for bench records', {}, 'project-key-required');
  }
  if (projectKey !== projectKey.trim() || hasControlChars(projectKey)) {
    return benchFailure(
      BENCH_ERROR_CODES.SCOPE_REQUIRED,
      'projectKey must be a trimmed string without control characters',
      { projectKey },
      'project-key-invalid',
    );
  }
  // 项目键规则唯一来源：host/project-scope.js（保留名/空串/长度都在那里）。
  const problem = projectKeyProblem(projectKey);
  if (problem !== null) {
    return benchFailure(
      BENCH_ERROR_CODES.SCOPE_REQUIRED,
      problem,
      { projectKey },
      'project-key-invalid',
    );
  }
  return null;
}

export function benchAliasProblem(alias) {
  if (typeof alias !== 'string' || alias.trim().length === 0 || alias !== alias.trim()) return 'alias-invalid';
  if (alias.length > 128 || hasControlChars(alias)) return 'alias-invalid';
  return null;
}

/**
 * 校验 bench 记录 schema。
 * 注意 bindings 每个 role 唯一、stableDeviceId 不重复；bindingRevision 必须为非负整数。
 */
export function validateBenchRecord(record) {
  if (!isPlainObject(record)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record must be an object', {}, 'invalid-bench');
  }
  const secretFailure = forbiddenSecretFailure(record, 'bench');
  if (secretFailure !== null) return secretFailure;
  for (const key of Object.keys(record)) {
    if (!BENCH_RECORD_FIELDS.includes(key)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BENCH,
        `bench record has unknown field ${key}`,
        { field: key },
        'unknown-bench-field',
      );
    }
  }
  for (const field of BENCH_RECORD_FIELDS) {
    if (!(field in record)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BENCH,
        `bench record is missing ${field}`,
        { field },
        'bench-field-required',
      );
    }
  }
  const projectFailure = benchProjectKeyFailure(record.projectKey);
  if (projectFailure !== null) return projectFailure;
  const profileFailure = targetProfileFailure(record.profileRef);
  if (profileFailure !== null) return profileFailure;
  if (typeof record.targetId !== 'string') {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'bench targetId must be a confirmed string identity',
      { targetId: record.targetId ?? null },
      'target-unverified',
    );
  }
  const target = normalizeTargetId(record.targetId);
  if (!target.ok) return target;
  if (target.profileRef !== record.profileRef) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `targetId profile ${target.profileRef} does not match bench profileRef ${record.profileRef}`,
      { profileRef: record.profileRef, targetProfileRef: target.profileRef },
      'target-profile-mismatch',
    );
  }
  if (typeof record.benchId !== 'string' || !BENCH_ID_PATTERN.test(record.benchId)) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'benchId must match bench-<32 lowercase hex>',
      { field: 'benchId' },
      'bench-id-invalid',
    );
  }
  const aliasProblem = benchAliasProblem(record.alias);
  if (aliasProblem !== null) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'bench alias must be a trimmed non-empty string of at most 128 chars',
      { field: 'alias' },
      aliasProblem,
    );
  }
  const bindingsResult = validateBindings(record.bindings);
  if (!bindingsResult.ok) return bindingsResult;
  if (!Number.isInteger(record.bindingRevision) || record.bindingRevision < 0) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'bindingRevision must be a non-negative integer',
      { field: 'bindingRevision' },
      'binding-revision-invalid',
    );
  }
  return { ok: true, bench: record, target };
}

/* ─────────────────────────── 修订、碰撞、重复 target、占用 ─────────────────────────── */

/**
 * expectedRevision 比较模型：不匹配返回 bench/revision-conflict；未提供时视为不强制。
 */
export function compareExpectedRevision(expectedRevision, actualRevision) {
  if (expectedRevision === undefined || expectedRevision === null) {
    return { ok: true, enforced: false };
  }
  if (!Number.isInteger(actualRevision) || actualRevision < 0
    || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return benchFailure(
      BENCH_ERROR_CODES.REVISION_CONFLICT,
      'expectedRevision and actualRevision must be non-negative integers',
      { expectedRevision, actualRevision },
      'invalid-revision',
    );
  }
  if (expectedRevision !== actualRevision) {
    return benchFailure(
      BENCH_ERROR_CODES.REVISION_CONFLICT,
      `revision conflict: expected ${expectedRevision}, actual ${actualRevision}`,
      { expectedRevision, actualRevision },
      'revision-mismatch',
    );
  }
  return { ok: true, enforced: true, revision: actualRevision };
}

/**
 * benchId 碰撞检测：同 benchId 但 projectKey 或 targetId 不一致 → bench/id-collision，拒绝覆盖。
 * 完全相同的 projectKey + targetId 视为同一记录的幂等读取/更新。
 */
export function checkBenchIdCollision(existingRecords, candidate) {
  if (!isPlainObject(candidate) || typeof candidate.benchId !== 'string') {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'candidate bench record is required', {}, 'invalid-candidate');
  }
  const existingList = Array.isArray(existingRecords)
    ? existingRecords
    : existingRecords === null || existingRecords === undefined
      ? []
      : [existingRecords];
  for (const existing of existingList) {
    if (!isPlainObject(existing) || existing.benchId !== candidate.benchId) continue;
    if (existing.projectKey !== candidate.projectKey || existing.targetId !== candidate.targetId) {
      return benchFailure(
        BENCH_ERROR_CODES.ID_COLLISION,
        `benchId ${candidate.benchId} collides with a different projectKey/targetId`,
        {
          benchId: candidate.benchId,
          existing: { projectKey: existing.projectKey ?? null, targetId: existing.targetId ?? null },
          candidate: { projectKey: candidate.projectKey ?? null, targetId: candidate.targetId ?? null },
        },
        'bench-id-collision',
      );
    }
  }
  return { ok: true };
}

/**
 * targetId 在项目内唯一：同项目同 targetId 绑定到不同 benchId → bench/duplicate-target。
 * 同一 benchId 的更新不算重复；不同项目的物理冲突由等价组准入（device-already-bound）判定。
 */
export function checkDuplicateTarget(existingRecords, candidate) {
  if (!isPlainObject(candidate) || typeof candidate.targetId !== 'string' || typeof candidate.projectKey !== 'string') {
    return benchFailure(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'candidate bench target is required', {}, 'invalid-candidate');
  }
  const existingList = Array.isArray(existingRecords)
    ? existingRecords
    : existingRecords === null || existingRecords === undefined
      ? []
      : [existingRecords];
  for (const existing of existingList) {
    if (!isPlainObject(existing)) continue;
    if (existing.projectKey !== candidate.projectKey) continue;
    if (existing.targetId !== candidate.targetId) continue;
    if (existing.benchId !== candidate.benchId) {
      return benchFailure(
        BENCH_ERROR_CODES.DUPLICATE_TARGET,
        `targetId ${candidate.targetId} is already bound in project ${candidate.projectKey}`,
        { projectKey: candidate.projectKey, targetId: candidate.targetId, existingBenchId: existing.benchId ?? null },
        'duplicate-target',
      );
    }
  }
  return { ok: true };
}

/** 占用判定：被其他占用者持有 → bench/device-in-use。 */
export function deviceUseVerdict({ occupant = null, requester = null } = {}) {
  if (occupant === null || occupant === undefined) {
    return { ok: true, available: true, occupant: null };
  }
  if (requester !== null && requester !== undefined && occupant === requester) {
    return { ok: true, available: true, occupant, sameRequester: true };
  }
  return benchFailure(
    BENCH_ERROR_CODES.DEVICE_IN_USE,
    'device is currently occupied by another session',
    { occupant, requester },
    'device-in-use',
  );
}

/** 候选歧义判定：多个不同候选 → bench/device-ambiguous。 */
export function candidateAmbiguityVerdict(candidates) {
  if (!Array.isArray(candidates)) {
    return { ok: false, code: BENCH_ERROR_CODES.INVALID_BINDING, reason: 'candidates-not-array', message: 'candidates must be an array' };
  }
  const unique = [...new Set(candidates.filter((item) => typeof item === 'string' && item.length > 0))];
  if (unique.length > 1) {
    return benchFailure(
      BENCH_ERROR_CODES.DEVICE_AMBIGUOUS,
      'more than one physical device matches the alias clues',
      { candidates: unique },
      'device-ambiguous',
    );
  }
  return { ok: true, ambiguous: false, candidate: unique.length === 1 ? unique[0] : null };
}

/* ─────────────────────────── 通道卡片纯模型 ─────────────────────────── */

/** 通道身份状态。 */
export const IDENTITY_STATUSES = Object.freeze(['unbound', 'candidate-unverified', 'bound']);

/**
 * 通道实时状态（封闭集合）：
 * offline / host-interface-seen / candidate / reachable / host-key-verified /
 * auth-ready / verified-online / occupied / ambiguous / disconnected / unverified。
 */
export const CHANNEL_LIVE_STATES = Object.freeze([
  'offline',
  'host-interface-seen',
  'candidate',
  'reachable',
  'host-key-verified',
  'auth-ready',
  'verified-online',
  'occupied',
  'ambiguous',
  'disconnected',
  'unverified',
]);

export const CHANNEL_CARD_FIELDS = Object.freeze([
  'channel',
  'bound',
  'identityStatus',
  'liveState',
  'verifiedCapabilities',
  'unverifiedCapabilities',
  'availableActions',
  'preconditions',
  'reason',
]);

export const CHANNEL_CARD_OPTIONAL_FIELDS = Object.freeze([
  'dependsOn',
  'occupiedReason',
  'derived',
  'bindable',
  'status',
  'available',
]);

/** 自动发现清单项状态枚举（供 P3 bench_list / 发现卡片复用）。 */
export const DISCOVERY_STATUSES = Object.freeze({
  HOST_INTERFACE_SEEN: 'host-interface-seen',
  CANDIDATE: 'candidate',
  IDENTITY_VERIFIED: 'identity-verified',
  BOUND_ONLINE: 'bound-online',
  BOUND_OFFLINE: 'bound-offline',
  OCCUPIED: 'occupied',
  AMBIGUOUS: 'ambiguous',
  UNVERIFIED: 'unverified',
});

export const DISCOVERY_STATUS_VALUES = Object.freeze(Object.values(DISCOVERY_STATUSES));

export const DISCOVERY_STATUS_TRUST = Object.freeze({
  'host-interface-seen': 'untrusted',
  candidate: 'untrusted',
  unverified: 'untrusted',
  ambiguous: 'untrusted',
  'identity-verified': 'verified',
  'bound-online': 'bound',
  'bound-offline': 'bound',
  occupied: 'bound',
});

/** 工具静态目录与动态设备清单分离：静态目录不枚举、不可变；动态清单按状态枚举设备。 */
export const INVENTORY_MODEL = Object.freeze({
  staticToolCatalog: Object.freeze({
    kind: 'static-tool-catalog',
    mutable: false,
    enumeratesDevices: false,
    itemStatuses: Object.freeze([]),
  }),
  dynamicDeviceManifest: Object.freeze({
    kind: 'dynamic-device-manifest',
    mutable: true,
    enumeratesDevices: true,
    itemStatuses: DISCOVERY_STATUS_VALUES,
  }),
  separationFields: Object.freeze(['kind', 'mutable', 'enumeratesDevices', 'itemStatuses']),
});

/** 卡片字段校验（返回问题描述或 null；供 P3 卡片构造后自检）。 */
export function channelCardProblem(card) {
  if (!isPlainObject(card)) return 'channel card must be an object';
  for (const field of CHANNEL_CARD_FIELDS) {
    if (!(field in card)) return `channel card is missing ${field}`;
  }
  if (!CHANNEL_KEYS.includes(card.channel)) return 'channel card has unknown channel';
  if (typeof card.bound !== 'boolean') return 'channel card bound must be boolean';
  if (!IDENTITY_STATUSES.includes(card.identityStatus)) return 'channel card has invalid identityStatus';
  if (!CHANNEL_LIVE_STATES.includes(card.liveState)) return 'channel card has invalid liveState';
  for (const field of ['verifiedCapabilities', 'unverifiedCapabilities', 'availableActions', 'preconditions']) {
    if (!Array.isArray(card[field]) || card[field].some((item) => typeof item !== 'string')) {
      return `channel card ${field} must be a string array`;
    }
  }
  if (card.reason !== null && typeof card.reason !== 'string') return 'channel card reason must be a string or null';
  return null;
}

const RTT_DERIVE_DEFAULT_DEPENDS_ON = Object.freeze({
  debugSessionRef: null,
  targetRef: null,
});

/**
 * RTT 派生规则：RTT 是 debug 通道的派生能力，不是可绑定物理通道。
 * 仅当 probeProtocolSupportsRtt && debugSessionActive && targetVerified && controlBlockFound
 * 全为真时 online/available；任一输入变化（会话断开、目标复位、控制块失效）立即回落到 offline/unverified。
 */
export function deriveRttChannel({
  probeProtocolSupportsRtt = false,
  debugSessionActive = false,
  targetVerified = false,
  controlBlockFound = false,
  debugSessionRef = null,
  targetRef = null,
} = {}) {
  const available = probeProtocolSupportsRtt === true
    && debugSessionActive === true
    && targetVerified === true
    && controlBlockFound === true;

  let status;
  let liveState;
  let reason;
  let preconditions;
  if (!probeProtocolSupportsRtt) {
    status = 'offline';
    liveState = 'offline';
    reason = 'probe-capability-missing';
    preconditions = ['probe-protocol-rtt', 'debug-session-active', 'target-verified', 'control-block-found'];
  } else if (!debugSessionActive) {
    status = 'offline';
    liveState = 'offline';
    reason = 'probe-capability-only';
    preconditions = ['debug-session-active', 'target-verified', 'control-block-found'];
  } else if (!targetVerified) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'target-unverified';
    preconditions = ['target-verified', 'control-block-found'];
  } else if (!controlBlockFound) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'control-block-not-found';
    preconditions = ['control-block-found'];
  } else {
    status = 'online';
    liveState = 'verified-online';
    reason = 'rtt-online';
    preconditions = [];
  }

  const dependsOn = Object.freeze({
    debugSessionRef: debugSessionRef ?? RTT_DERIVE_DEFAULT_DEPENDS_ON.debugSessionRef,
    targetRef: targetRef ?? RTT_DERIVE_DEFAULT_DEPENDS_ON.targetRef,
  });

  return Object.freeze({
    channel: 'rtt',
    bound: false,
    bindable: false,
    derived: true,
    identityStatus: 'unbound',
    liveState,
    status,
    available,
    verifiedCapabilities: available ? Object.freeze(['rtt']) : Object.freeze([]),
    unverifiedCapabilities: available ? Object.freeze([]) : Object.freeze(['rtt']),
    availableActions: available ? Object.freeze(['rtt-read', 'rtt-write']) : Object.freeze([]),
    preconditions: Object.freeze(preconditions),
    reason,
    dependsOn,
  });
}

/**
 * SSH 在线状态纯函数。
 *
 * - 未配置且 discovery 未受信任 → identityStatus candidate-unverified、liveState candidate，不可控；
 * - 只有 configured && reachable && hostKeyVerified && authReady 且未被占用才 controllable；
 * - occupied 时返回 occupied 并附 occupiedReason。
 */
export function deriveSshStatus({
  configured = false,
  reachable = false,
  hostKeyVerified = false,
  authReady = false,
  sessionOccupied = false,
  occupiedReason = null,
  trustedDiscovery = null,
} = {}) {
  const configuredFlag = configured === true;
  const occupied = sessionOccupied === true;
  const occupiedReasonText = occupied
    ? (typeof occupiedReason === 'string' && occupiedReason.length > 0 ? occupiedReason : 'session-occupied')
    : null;

  let identityStatus;
  let bound;
  let liveState;
  let controllable;
  let reason;
  let verifiedCapabilities;
  let unverifiedCapabilities;
  let availableActions;
  let preconditions;

  if (!configuredFlag) {
    bound = false;
    controllable = false;
    verifiedCapabilities = [];
    unverifiedCapabilities = ['control'];
    availableActions = [];
    if (trustedDiscovery === false) {
      identityStatus = 'candidate-unverified';
      liveState = 'candidate';
      reason = 'ssh-discovery-untrusted';
      preconditions = ['configured', 'trusted-identity', 'host-key-verified', 'auth-ready'];
    } else if (trustedDiscovery === true) {
      identityStatus = 'candidate-unverified';
      liveState = 'candidate';
      reason = 'ssh-discovery-not-configured';
      preconditions = ['configured', 'host-key-verified', 'auth-ready'];
    } else {
      identityStatus = 'unbound';
      liveState = 'offline';
      reason = 'ssh-unconfigured';
      preconditions = ['configured', 'host-key-verified', 'auth-ready'];
    }
  } else {
    identityStatus = 'bound';
    bound = true;
    if (occupied) {
      controllable = false;
      liveState = 'occupied';
      reason = 'ssh-session-occupied';
      verifiedCapabilities = [];
      unverifiedCapabilities = ['control'];
      availableActions = [];
      preconditions = ['session-release'];
    } else if (!reachable) {
      controllable = false;
      liveState = 'offline';
      reason = 'ssh-unreachable';
      verifiedCapabilities = [];
      unverifiedCapabilities = ['control'];
      availableActions = [];
      preconditions = ['reachable', 'host-key-verified', 'auth-ready'];
    } else if (!hostKeyVerified) {
      controllable = false;
      liveState = 'reachable';
      reason = 'ssh-host-key-unverified';
      verifiedCapabilities = [];
      unverifiedCapabilities = ['control'];
      availableActions = [];
      preconditions = ['host-key-verified', 'auth-ready'];
    } else if (!authReady) {
      controllable = false;
      liveState = 'host-key-verified';
      reason = 'ssh-auth-not-ready';
      verifiedCapabilities = [];
      unverifiedCapabilities = ['control'];
      availableActions = [];
      preconditions = ['auth-ready'];
    } else {
      controllable = true;
      liveState = 'verified-online';
      reason = 'ssh-controllable';
      verifiedCapabilities = ['ssh', 'shell', 'control'];
      unverifiedCapabilities = [];
      availableActions = ['ssh-open', 'ssh-control'];
      preconditions = [];
    }
  }

  return Object.freeze({
    channel: 'ssh',
    bound,
    configured: configuredFlag,
    identityStatus,
    liveState,
    controllable,
    occupied,
    occupiedReason: occupiedReasonText,
    verifiedCapabilities: Object.freeze(verifiedCapabilities),
    unverifiedCapabilities: Object.freeze(unverifiedCapabilities),
    availableActions: Object.freeze(availableActions),
    preconditions: Object.freeze(preconditions),
    reason,
  });
}

/** 绑定输入里允许的 credentialRef 形态；仅引用，不承载密钥/口令。 */
export function credentialRefProblem(value) {
  if (typeof value !== 'string' || !CREDENTIAL_REF_PATTERN.test(value)) return 'credential-ref-invalid';
  return null;
}

/** 供外部做常量一致性检查：确保任务要求的稳定冲突码全部在枚举内。 */
export const REQUIRED_CONFLICT_CODES = Object.freeze([
  'bench/unstable-device-id',
  'bench/duplicate-target',
  'bench/duplicate-binding',
  'bench/binding-conflict',
  'bench/device-already-bound',
  'bench/device-ambiguous',
  'bench/identity-mismatch',
  'bench/device-in-use',
  'bench/target-unverified',
  'bench/scope-required',
  'bench/target-profile-unsupported',
  'bench/id-collision',
  'bench/revision-conflict',
]);

/** 仅用于内部常量集合的确定性校验辅助。 */
export function hasRequiredConflictCodes() {
  return REQUIRED_CONFLICT_CODES.every((code) => BENCH_CONFLICT_CODES.includes(code));
}
