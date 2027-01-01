import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BENCH_CONFLICT_CODES,
  BENCH_ERROR_CODES,
  BENCH_ID_DOMAIN,
  BENCH_ID_INPUT_VERSION,
  BENCH_ID_MIN_BITS,
  BENCH_ID_PATTERN,
  BINDABLE_CHANNEL_ROLES,
  CANDIDATE_ONLY_IDENTITY_SOURCES,
  CHANNEL_CARD_FIELDS,
  CHANNEL_KEYS,
  CHANNEL_LIVE_STATES,
  DISCOVERY_STATUSES,
  DISCOVERY_STATUS_TRUST,
  DISCOVERY_STATUS_VALUES,
  FORBIDDEN_IDENTITY_SOURCES,
  IDENTITY_SOURCE,
  IDENTITY_STATUSES,
  INVENTORY_MODEL,
  KIND_ALLOWED_IDENTITY_SOURCES,
  NON_BINDABLE_CHANNEL_ROLES,
  REQUIRED_CONFLICT_CODES,
  ROLE_ALLOWED_STABLE_ID_KINDS,
  STABLE_ID_CASE_RULES,
  STABLE_ID_KINDS,
  STABLE_ID_ROLES,
  TARGET_PROFILES,
  TRUSTED_IDENTITY_SOURCES,
  UNSUPPORTED_TARGET_PROFILES,
  benchAliasProblem,
  benchFailure,
  bindableRoleProblem,
  candidateAmbiguityVerdict,
  channelCardProblem,
  checkBenchIdCollision,
  checkDuplicateTarget,
  compareExpectedRevision,
  compareOptionalRevision,
  createHostEvidence as contractCreateHostEvidence,
  credentialRefProblem,
  deriveBenchIdFromRecordFields,
  deriveRttChannel,
  deriveSshStatus,
  deviceUseVerdict,
  forbiddenSecretFailure,
  hasRequiredConflictCodes,
  identitySourceFailure,
  isHostEvidence,
  nextRevision,
  normalizeSshFingerprintToken,
  normalizeTargetId,
  parseStableDeviceId,
  validateBenchRecord,
  validateBinding,
  validateBindings,
} from '../host/bench-contract.js';
import {
  EQUIVALENCE_KEY_PREFIX,
  OWNERSHIP_KEY_PREFIX,
  canonicalOwnershipKey,
  createStableDeviceId,
  createStableDeviceIdFromHostEvidence,
  deriveBenchId,
  deriveBenchIdWithSalt,
  equivalenceKeys,
  identityEvidenceVerdict,
  ownershipConflictVerdict,
  resolveBenchIdCollision,
  resolveTargetId,
  resolveTargetProfile,
  sha256Hex,
  verifyBenchId,
} from '../host/bench-identity.js';
// 真实 Host 证据只能由 Host 枚举层 issuer 铸造（契约导出只返回 bench/host-issuer-required）。
import { createHostEvidence } from '../host/bench-host-issuer.js';

const MAC = 'AA:BB:CC:DD:EE:01';
const MAC_OTHER = 'AA:BB:CC:DD:EE:02';
const UID24 = '0123456789abcdef01234567';
const UID24_OTHER = 'fedcba9876543210fedcba98';
const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
// 规范编码：最后一个 base64 字符索引低 2 位必须为 0（'E' = 4）。
const FINGERPRINT_OTHER = `SHA256:${'A'.repeat(42)}E`;
const FINGERPRINT_CASE_VARIANT = `SHA256:${'a'.repeat(42)}E`;
const SERIAL = 'ABC123';
const CONTAINER = '{12345678-1234-1234-1234-123456789ABC}';
const CONTAINER_OTHER = '{87654321-4321-4321-4321-CBA987654321}';
const PNP_PARENT = 'USB\\VID_303A&PID_1001\\5&1a2b3c&0&1';
const ROOT_HUB_PARENT = 'USB\\ROOT_HUB30\\4&ABCDEF&0&0';
const PROJECT_A = 'project-alpha';
const PROJECT_B = 'project-beta';
const VALID_CREDENTIAL_REF = 'credref:v1:ssh-credential-1';

const serialEvidence = (overrides = {}) => createHostEvidence({
  role: 'serial',
  kind: 'usb-serial',
  identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL,
  serial: SERIAL,
  ...overrides,
});

const macEvidence = (role = 'probe', overrides = {}) => createHostEvidence({
  role,
  kind: 'usb-mac',
  identitySource: IDENTITY_SOURCE.USB_MAC,
  mac: MAC,
  ...overrides,
});

const sshEvidence = (overrides = {}) => createHostEvidence({
  role: 'ssh',
  kind: 'ssh-host',
  identitySource: IDENTITY_SOURCE.SSH_CONFIGURED_HOST_KEY,
  hostRef: 'bench-host-1',
  hostKeyFingerprint: FINGERPRINT,
  ...overrides,
});

const idFromEvidence = (role, evidence, options = {}) => {
  if (evidence?.ok === false) return evidence;
  return createStableDeviceId({ role, hostEvidence: evidence, ...options });
};

const serialId = (overrides = {}) => idFromEvidence('serial', serialEvidence(overrides));

const macId = (role = 'probe', overrides = {}) => idFromEvidence(role, macEvidence(role, overrides));

const sshId = (overrides = {}) => idFromEvidence('ssh', sshEvidence(overrides));

const stableFromHostInput = (input) => {
  const evidence = createHostEvidence(input);
  if (!evidence.ok) return evidence;
  return createStableDeviceId({ role: input.role, hostEvidence: evidence });
};

const serialBinding = (overrides = {}) => ({
  role: 'serial',
  stableDeviceId: serialId().stableDeviceId,
  identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL,
  ...overrides,
});

const probeBinding = (overrides = {}) => ({
  role: 'probe',
  stableDeviceId: macId('probe').stableDeviceId,
  identitySource: IDENTITY_SOURCE.USB_MAC,
  probeRef: 'probe-ref-1',
  deviceRef: `esp32s3:${MAC}`,
  ...overrides,
});

const sshBinding = (overrides = {}) => ({
  role: 'ssh',
  stableDeviceId: sshId().stableDeviceId,
  identitySource: IDENTITY_SOURCE.SSH_CONFIGURED_HOST_KEY,
  hostRef: 'bench-host-1',
  hostKeyFingerprint: FINGERPRINT,
  credentialRef: VALID_CREDENTIAL_REF,
  ...overrides,
});

const BASE_BENCH_ID = deriveBenchId({
  projectKey: PROJECT_A,
  profileRef: 'esp32s3',
  targetId: `esp32s3:${MAC}`,
  roles: ['serial', 'probe'],
  verified: true,
}).benchId;

const benchRecord = (overrides = {}) => ({
  benchId: BASE_BENCH_ID,
  projectKey: PROJECT_A,
  targetId: `esp32s3:${MAC}`,
  alias: 'bench-alpha',
  profileRef: 'esp32s3',
  bindings: [serialBinding(), probeBinding()],
  bindingRevision: 0,
  ...overrides,
});

const SSH_IDENTITY = Object.freeze({
  hostRef: 'bench-host-1',
  hostKeyFingerprint: FINGERPRINT,
  credentialRef: VALID_CREDENTIAL_REF,
});

const sshStatusInput = (overrides = {}) => ({
  configured: true,
  trustedDiscovery: true,
  reachable: true,
  hostKeyVerified: true,
  authReady: true,
  ...SSH_IDENTITY,
  ...overrides,
});

test('P1 契约常量：角色、profile、冲突码枚举完整且封闭', () => {
  assert.deepEqual(CHANNEL_KEYS, ['serial', 'debug', 'rtt', 'ssh', 'logic', 'power']);
  assert.deepEqual(BINDABLE_CHANNEL_ROLES, ['probe', 'serial', 'power', 'logic', 'ssh']);
  assert.deepEqual(NON_BINDABLE_CHANNEL_ROLES, ['debug', 'rtt']);
  assert.deepEqual(STABLE_ID_ROLES, ['probe', 'serial', 'power', 'logic', 'ssh', 'target']);
  assert.deepEqual(STABLE_ID_KINDS, ['usb-serial', 'pnp-serial', 'usb-mac', 'chip-uid24', 'ssh-host']);
  assert.deepEqual(TARGET_PROFILES, ['esp32s3', 'stm32u5a5']);
  assert.ok(UNSUPPORTED_TARGET_PROFILES.includes('arm-cortex-m'));

  assert.deepEqual(REQUIRED_CONFLICT_CODES, [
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
  assert.equal(hasRequiredConflictCodes(), true);
  assert.equal(new Set(BENCH_CONFLICT_CODES).size, BENCH_CONFLICT_CODES.length, '冲突码不得重复');
  for (const code of REQUIRED_CONFLICT_CODES) {
    assert.ok(BENCH_CONFLICT_CODES.includes(code), `缺少必需冲突码 ${code}`);
  }
  for (const code of Object.values(BENCH_ERROR_CODES)) {
    assert.ok(code.startsWith('bench/'), `冲突码必须以 bench/ 开头：${code}`);
  }
  assert.equal(BENCH_ERROR_CODES.RTT_NOT_BINDABLE, 'bench/rtt-not-bindable');
  assert.equal(BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE, 'bench/unsupported-binding-role');
  assert.equal(BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN, 'bench/secret-field-forbidden');
  assert.equal(BENCH_ERROR_CODES.INVALID_CARD, 'bench/invalid-card');
  assert.equal(BENCH_ID_DOMAIN, 'skylight-bench-v1');
  assert.equal(BENCH_ID_INPUT_VERSION, 1);
  assert.equal(BENCH_ID_MIN_BITS, 128);
});

test('P1 身份来源：可信 / 候选 / 禁止三组互不重叠，来源必须与 kind 匹配', () => {
  for (const source of [
    'usb-descriptor-serial',
    'pnp-serial-verified',
    'usb-mac',
    'chip-uid24',
    'emk-pnp-serial',
  ]) {
    assert.ok(TRUSTED_IDENTITY_SOURCES.includes(source), `可信来源缺少 ${source}`);
  }
  assert.ok(TRUSTED_IDENTITY_SOURCES.includes('ssh-configured-host-key'));
  for (const source of ['mdns-discovery', 'dns-discovery', 'lan-scan']) {
    assert.ok(CANDIDATE_ONLY_IDENTITY_SOURCES.includes(source));
    assert.equal(TRUSTED_IDENTITY_SOURCES.includes(source), false);
  }
  for (const source of ['pnp-instance', 'path', 'label', 'adapter-fallback', 'emk-path-fallback']) {
    assert.ok(FORBIDDEN_IDENTITY_SOURCES.includes(source));
    assert.equal(TRUSTED_IDENTITY_SOURCES.includes(source), false);
  }
  for (const source of TRUSTED_IDENTITY_SOURCES) {
    assert.equal(CANDIDATE_ONLY_IDENTITY_SOURCES.includes(source), false);
    assert.equal(FORBIDDEN_IDENTITY_SOURCES.includes(source), false);
  }
  for (const [kind, sources] of Object.entries(KIND_ALLOWED_IDENTITY_SOURCES)) {
    assert.ok(STABLE_ID_KINDS.includes(kind));
    assert.ok(sources.length > 0);
    for (const source of sources) assert.ok(TRUSTED_IDENTITY_SOURCES.includes(source));
  }
  for (const kind of STABLE_ID_KINDS) {
    assert.ok(Array.isArray(KIND_ALLOWED_IDENTITY_SOURCES[kind]));
  }

  const sourceRejections = [
    [null, 'identity-source-required'],
    ['', 'identity-source-required'],
    ['client-self-reported', 'identity-source-unknown'],
    ['mdns-discovery', 'identity-source-untrusted-candidate'],
    ['pnp-instance', 'identity-source-forbidden'],
    ['emk-path-fallback', 'identity-source-forbidden'],
    ['path', 'identity-source-forbidden'],
    ['label', 'identity-source-forbidden'],
    ['adapter-fallback', 'identity-source-forbidden'],
  ];
  for (const [source, reason] of sourceRejections) {
    const result = identitySourceFailure('usb-serial', source);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'bench/unstable-device-id');
    assert.equal(result.reason, reason);
  }
  const kindMismatch = identitySourceFailure('usb-mac', IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL);
  assert.equal(kindMismatch.code, 'bench/unstable-device-id');
  assert.equal(kindMismatch.reason, 'identity-source-kind-mismatch');
});

test('P1 稳定设备 ID：大小写规则与 VID/PID 辅助证据表驱动', () => {
  assert.deepEqual(STABLE_ID_CASE_RULES, {
    'usb-serial': 'case-sensitive',
    'pnp-serial': 'case-insensitive-uppercase',
    'usb-mac': 'case-insensitive-uppercase',
    'chip-uid24': 'case-insensitive-lowercase',
    'ssh-host': 'host-ref-lowercase-fingerprint-preserved',
  });
  assert.deepEqual(ROLE_ALLOWED_STABLE_ID_KINDS.ssh, ['ssh-host']);

  const validCases = [
    {
      label: 'USB serial 保留原始大小写',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'AbC123' },
      expected: 'bench-v1:serial:usb-serial:AbC123',
      caseSensitive: true,
    },
    {
      label: 'USB serial 相同字符不同大小写生成不同 ID',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'abc123' },
      expected: 'bench-v1:serial:usb-serial:abc123',
      caseSensitive: true,
    },
    {
      label: 'PnP serial 大写归一（pnp-serial-verified）',
      input: { role: 'probe', kind: 'pnp-serial', identitySource: 'pnp-serial-verified', serial: 'ab-12' },
      expected: 'bench-v1:probe:pnp-serial:AB-12',
      caseSensitive: false,
    },
    {
      label: 'EMK PnP serial 同样大写归一',
      input: { role: 'power', kind: 'pnp-serial', identitySource: 'emk-pnp-serial', serial: 'emk-77' },
      expected: 'bench-v1:power:pnp-serial:EMK-77',
      caseSensitive: false,
    },
    {
      label: 'MAC 小写输入 → 大写冒号六段',
      input: { role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac: 'aa:bb:cc:dd:ee:01' },
      expected: `bench-v1:probe:usb-mac:${MAC}`,
      caseSensitive: false,
    },
    {
      label: 'MAC 连字符/连续输入 → 同一规范化',
      input: { role: 'target', kind: 'usb-mac', identitySource: 'usb-mac', mac: 'aabbccddee01' },
      expected: `bench-v1:target:usb-mac:${MAC}`,
      caseSensitive: false,
    },
    {
      label: 'chip-uid24 大写输入 → 小写归一',
      input: { role: 'target', kind: 'chip-uid24', identitySource: 'chip-uid24', uid24: UID24.toUpperCase() },
      expected: `bench-v1:target:chip-uid24:${UID24}`,
      caseSensitive: false,
    },
    {
      label: 'chip-uid24 接受 stm32u5a5: 前缀',
      input: { role: 'target', kind: 'chip-uid24', identitySource: 'chip-uid24', uid: `stm32u5a5:${UID24}` },
      expected: `bench-v1:target:chip-uid24:${UID24}`,
      caseSensitive: false,
    },
    {
      label: 'ssH-host 稳定身份由 hostRef + 指纹组成',
      input: {
        role: 'ssh',
        kind: 'ssh-host',
        identitySource: 'ssh-configured-host-key',
        hostRef: 'bench-host-1',
        hostKeyFingerprint: FINGERPRINT,
      },
      expected: `bench-v1:ssh:ssh-host:bench-host-1:sha256-${'A'.repeat(43)}`,
      caseSensitive: false,
    },
  ];

  for (const item of validCases) {
    const result = stableFromHostInput(item.input);
    assert.equal(result.ok, true, `${item.label}: ${JSON.stringify(result)}`);
    assert.equal(result.stableDeviceId, item.expected, item.label);
    assert.equal(result.caseSensitive, item.caseSensitive, item.label);
    const parsed = parseStableDeviceId(result.stableDeviceId);
    assert.equal(parsed.ok, true, `${item.label} parse`);
    assert.equal(parsed.kind, item.input.kind);
    assert.equal(Object.isFrozen(result), true, `${item.label} 冻结结果`);
    assert.equal(isHostEvidence(result.hostEvidence), true, `${item.label} 可追溯 Host 证据`);
  }

  // 大小写不敏感 kind：同值不同大小写映射到同一 ID / 等价键。
  const pnpUpper = serialEvidence({ kind: 'pnp-serial', identitySource: 'pnp-serial-verified', role: 'probe', serial: 'AB-12' });
  const pnpLower = serialEvidence({ kind: 'pnp-serial', identitySource: 'pnp-serial-verified', role: 'probe', serial: 'ab-12' });
  assert.equal(idFromEvidence('probe', pnpUpper).stableDeviceId, idFromEvidence('probe', pnpLower).stableDeviceId);
  const macLower = macId('probe', { mac: MAC.toLowerCase() });
  const macUpper = macId('probe', { mac: MAC });
  assert.equal(macLower.stableDeviceId, macUpper.stableDeviceId);
  const uidUpper = macId('target', { kind: 'chip-uid24', identitySource: 'chip-uid24', uid24: UID24.toUpperCase(), mac: undefined });
  const uidLower = macId('target', { kind: 'chip-uid24', identitySource: 'chip-uid24', uid24: UID24, mac: undefined });
  assert.equal(uidUpper.stableDeviceId, uidLower.stableDeviceId);

  // 大小写敏感 kind：USB serial 同值不同大小写必须是不同设备 ID。
  const serialLower = serialId({ serial: 'abc123' });
  const serialUpper = serialId({ serial: 'ABC123' });
  assert.notEqual(serialLower.stableDeviceId, serialUpper.stableDeviceId);

  // SSH：hostRef 或指纹变化 → 不同 ID；私有指纹载荷大小写敏感。
  assert.notEqual(sshId({ hostRef: 'bench-host-2' }).stableDeviceId, sshId().stableDeviceId);
  assert.notEqual(sshId({ hostKeyFingerprint: FINGERPRINT_OTHER }).stableDeviceId, sshId().stableDeviceId);
  const fingerprintCaseA = createStableDeviceId({
    role: 'ssh',
    hostEvidence: createHostEvidence({
      role: 'ssh',
      kind: 'ssh-host',
      identitySource: 'ssh-configured-host-key',
      hostRef: 'bench-host-1',
      hostKeyFingerprint: `SHA256:${'A'.repeat(42)}E`,
    }),
  });
  const fingerprintCaseB = createStableDeviceId({
    role: 'ssh',
    hostEvidence: createHostEvidence({
      role: 'ssh',
      kind: 'ssh-host',
      identitySource: 'ssh-configured-host-key',
      hostRef: 'bench-host-1',
      hostKeyFingerprint: FINGERPRINT_CASE_VARIANT,
    }),
  });
  assert.equal(fingerprintCaseA.ok, true);
  assert.equal(fingerprintCaseB.ok, true);
  assert.notEqual(fingerprintCaseA.stableDeviceId, fingerprintCaseB.stableDeviceId, 'SSH 指纹载荷大小写敏感');

  // VID/PID：不进入 stableDeviceId，只作为辅助证据；克隆判定要求 VID/PID + 实例上下文都匹配。
  const vidA = serialId({ vendorId: '303A', productId: '1001', instanceToken: 'enum-instance-1' });
  const vidB = serialId({ vendorId: '0483', productId: '5740', instanceToken: 'enum-instance-1' });
  assert.equal(vidA.stableDeviceId, vidB.stableDeviceId, 'VID/PID 变化不改变 serial 稳定键');
  assert.equal(vidA.auxiliary.vidPid, '303A:1001');
  assert.equal(vidB.auxiliary.vidPid, '0483:5740');
  const vidAReplay = serialId({ vendorId: '303A', productId: '1001', instanceToken: 'enum-instance-1' });
  assert.equal(identityEvidenceVerdict(vidA, vidAReplay).ok, true);
  const cloneVerdict = identityEvidenceVerdict(vidA, vidB);
  assert.equal(cloneVerdict.ok, false);
  assert.equal(cloneVerdict.code, 'bench/identity-mismatch');
  assert.equal(cloneVerdict.reason, 'vid-pid-mismatch');
  const vidOnly = serialId({ instanceToken: 'enum-instance-1' });
  const missingVid = identityEvidenceVerdict(vidOnly, vidA);
  assert.equal(missingVid.ok, false, '缺少 VID/PID 不得确认一致');
  assert.equal(missingVid.reason, 'vid-pid-context-unverified');
  assert.equal(missingVid.details.vidPidMatched, false);
  const missingEvidence = identityEvidenceVerdict(vidA, { stableDeviceId: vidA.stableDeviceId, auxiliary: { vidPid: null } });
  assert.equal(missingEvidence.ok, false);
  assert.equal(missingEvidence.reason, 'vid-pid-context-unverified');
  // 同 VID/PID 但不同/缺失枚举实例上下文 → 不确认同一物理设备。
  const sameVidDifferentInstance = serialId({ vendorId: '303A', productId: '1001', instanceToken: 'enum-instance-2' });
  const instanceMismatch = identityEvidenceVerdict(vidA, sameVidDifferentInstance);
  assert.equal(instanceMismatch.ok, false);
  assert.equal(instanceMismatch.reason, 'instance-mismatch');
  assert.equal(instanceMismatch.details.instanceMatched, false);
  const sameVidNoInstance = serialId({ vendorId: '303A', productId: '1001' });
  const instanceMissing = identityEvidenceVerdict(vidA, sameVidNoInstance);
  assert.equal(instanceMissing.ok, false);
  assert.equal(instanceMissing.reason, 'instance-context-unverified');

  // 系统升级/重枚举后 COM 路径或设备路径变化：路径不进入稳定 ID，稳定 ID 保持不变。
  const beforeReboot = serialId({
    serial: SERIAL,
    portPath: 'COM3',
    devicePath: '\\?\\usb#vid_303a&pid_1001#ABC123#{guid}',
  });
  const afterReboot = serialId({
    serial: SERIAL,
    portPath: 'COM9',
    devicePath: '\\?\\usb#vid_303a&pid_1001#ABC123#{other-guid}',
  });
  assert.equal(beforeReboot.ok, true);
  assert.equal(afterReboot.ok, true);
  assert.equal(beforeReboot.stableDeviceId, afterReboot.stableDeviceId, '路径变化不改变稳定设备 ID');
  assert.equal(beforeReboot.stableDeviceId, serialUpper.stableDeviceId);
});

test('P1 稳定设备 ID 拒绝表：COM/路径/PnP/空串/控制字符/无来源/EMK 回退', () => {
  const rejections = [
    {
      label: 'COM 号',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'COM3' },
      reason: 'locator-or-path',
    },
    {
      label: '含 COM 的设备路径',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: '\\\\.\\COM3' },
      reason: 'locator-or-path',
    },
    {
      label: '\\\\?\\ 设备路径',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: '\\\\?\\usb#vid_303a&pid_1001#abc' },
      reason: 'locator-or-path',
    },
    {
      label: '/dev 设备路径',
      input: { role: 'serial', kind: 'pnp-serial', identitySource: 'pnp-serial-verified', serial: '/dev/ttyUSB0' },
      reason: 'locator-or-path',
    },
    {
      label: 'USB 接口路径',
      input: { role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac: 'usb#vid_303a&pid_1001#aa:bb:cc:dd:ee:01' },
      reason: 'invalid-usb-mac',
    },
    {
      label: '位置型 PnP 实例（带反斜杠）',
      input: { role: 'probe', kind: 'pnp-serial', identitySource: 'pnp-serial-verified', serial: 'USB\\VID_303A&PID_1001\\5&1a2b3c&0&1' },
      reason: 'locator-or-path',
    },
    {
      label: '位置型 PnP 实例（位置段 &）',
      input: { role: 'probe', kind: 'pnp-serial', identitySource: 'pnp-serial-verified', serial: '5&1a2b3c&0&1' },
      reason: 'invalid-pnp-serial',
    },
    {
      label: '位置型 pnp-instance 来源',
      input: { role: 'probe', kind: 'pnp-serial', identitySource: 'pnp-instance', serial: '5&1a2b3c&0&1' },
      reason: 'identity-source-forbidden',
    },
    {
      label: 'EMK850 path 回退来源',
      input: { role: 'serial', kind: 'pnp-serial', identitySource: 'emk-path-fallback', serial: 'EMK850-PATH-0001' },
      reason: 'identity-source-forbidden',
    },
    {
      label: 'EMK850 设备路径值',
      input: { role: 'serial', kind: 'pnp-serial', identitySource: 'emk-pnp-serial', serial: '\\\\?\\emk850\\path\\1' },
      reason: 'locator-or-path',
    },
    {
      label: '空串',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: '' },
      reason: 'locator-or-path',
    },
    {
      label: '首尾空白',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: ' ABC123 ' },
      reason: 'locator-or-path',
    },
    {
      label: '控制字符',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ABC\u0001DEF' },
      reason: 'locator-or-path',
    },
    {
      label: '无 identitySource 的 serial',
      input: { role: 'serial', kind: 'usb-serial', serial: 'ABC123' },
      reason: 'identity-source-required',
    },
    {
      label: '未知 identitySource',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'user-claim', serial: 'ABC123' },
      reason: 'identity-source-unknown',
    },
    {
      label: 'mDNS 候选来源不可进入绑定',
      input: { role: 'serial', kind: 'usb-serial', identitySource: 'mdns-discovery', serial: 'ABC123' },
      reason: 'identity-source-untrusted-candidate',
    },
    {
      label: '来源与 kind 错配',
      input: { role: 'serial', kind: 'usb-mac', identitySource: 'usb-descriptor-serial', mac: MAC },
      reason: 'identity-source-kind-mismatch',
    },
    {
      label: 'SSH 无指纹',
      input: { role: 'ssh', kind: 'ssh-host', identitySource: 'ssh-configured-host-key', hostRef: 'bench-host-1' },
      reason: 'ssh-fingerprint-required',
    },
    {
      label: 'SSH 无 hostRef',
      input: { role: 'ssh', kind: 'ssh-host', identitySource: 'ssh-configured-host-key', hostKeyFingerprint: FINGERPRINT },
      reason: 'ssh-host-ref-required',
    },
    {
      label: 'SSH 非法指纹',
      input: {
        role: 'ssh',
        kind: 'ssh-host',
        identitySource: 'ssh-configured-host-key',
        hostRef: 'bench-host-1',
        hostKeyFingerprint: 'SHA256:too-short',
      },
      reason: 'ssh-fingerprint-invalid',
    },
    {
      label: 'SSH 非规范指纹低 2 位',
      input: {
        role: 'ssh',
        kind: 'ssh-host',
        identitySource: 'ssh-configured-host-key',
        hostRef: 'bench-host-1',
        hostKeyFingerprint: `SHA256:${'A'.repeat(42)}B`,
      },
      reason: 'ssh-fingerprint-invalid',
    },
    {
      label: 'SSH 私钥字段',
      input: {
        role: 'ssh',
        kind: 'ssh-host',
        identitySource: 'ssh-configured-host-key',
        hostRef: 'bench-host-1',
        hostKeyFingerprint: FINGERPRINT,
        privateKey: 'x',
      },
      code: 'bench/secret-field-forbidden',
    },
    {
      label: 'SSH 口令字段',
      input: {
        role: 'ssh',
        kind: 'ssh-host',
        identitySource: 'ssh-configured-host-key',
        hostRef: 'bench-host-1',
        hostKeyFingerprint: FINGERPRINT,
        password: 'x',
      },
      code: 'bench/secret-field-forbidden',
    },
    {
      label: 'SSH passphrase 字段',
      input: {
        role: 'ssh',
        kind: 'ssh-host',
        identitySource: 'ssh-configured-host-key',
        hostRef: 'bench-host-1',
        hostKeyFingerprint: FINGERPRINT,
        passphrase: 'x',
      },
      code: 'bench/secret-field-forbidden',
    },
  ];

  for (const item of rejections) {
    const result = createStableDeviceId(item.input);
    assert.equal(result.ok, false, `${item.label} 应被拒绝`);
    assert.equal(result.code, item.code ?? BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, item.label);
    if (item.reason !== undefined) assert.equal(result.reason, item.reason, item.label);
  }

  // 自报可信来源但没有 Host 证据载体：即使值本身合法也必须 fail-closed。
  const callerAsserted = createStableDeviceId({
    role: 'serial',
    kind: 'usb-serial',
    identitySource: 'usb-descriptor-serial',
    serial: 'CALLER-ASSERTED-SERIAL',
  });
  assert.equal(callerAsserted.ok, false);
  assert.equal(callerAsserted.code, 'bench/unstable-device-id');
  assert.equal(callerAsserted.reason, 'identity-source-not-host-evidence');

  // Host 证据工厂拒绝未知字段/秘密字段与非法值；普通对象无法伪造品牌。
  const forgedEvidence = { ok: true, kind: 'usb-serial', identitySource: 'usb-descriptor-serial', canonical: 'X' };
  assert.equal(isHostEvidence(forgedEvidence), false);
  const forgedId = createStableDeviceId({ role: 'serial', hostEvidence: forgedEvidence });
  assert.equal(forgedId.ok, false);
  assert.equal(forgedId.reason, 'identity-source-not-host-evidence');
  const unknownEvidenceField = createHostEvidence({
    role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ABC123', extraField: 1,
  });
  assert.equal(unknownEvidenceField.ok, false);
  assert.equal(unknownEvidenceField.reason, 'unknown-evidence-field');
  const evidenceWithSecret = createHostEvidence({
    role: 'ssh', kind: 'ssh-host', identitySource: 'ssh-configured-host-key', hostRef: 'bench-host-1',
    hostKeyFingerprint: FINGERPRINT, password: 'x',
  });
  assert.equal(evidenceWithSecret.ok, false);
  assert.equal(evidenceWithSecret.code, 'bench/secret-field-forbidden');
  // 工厂产物冻结、品牌不可枚举，外部改写无效。
  const frozenEvidence = serialEvidence();
  assert.equal(Object.isFrozen(frozenEvidence), true);
  assert.equal(Object.getOwnPropertySymbols(frozenEvidence).some((sym) => frozenEvidence[sym] === true), true);
  assert.equal(Object.keys(frozenEvidence).includes('hostEvidence'), false);

  // 非稳定 ID 的角色路径：RTT 不可绑定；debug/未知角色不在 bindable 集合。
  const rtt = createStableDeviceId({ role: 'rtt', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC });
  assert.equal(rtt.code, 'bench/rtt-not-bindable');
  const debugRole = createStableDeviceId({ role: 'debug', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC });
  assert.equal(debugRole.code, 'bench/unsupported-binding-role');
  assert.equal(bindableRoleProblem('rtt').code, 'bench/rtt-not-bindable');
  assert.equal(bindableRoleProblem('debug').code, 'bench/unsupported-binding-role');
  assert.equal(bindableRoleProblem('probe'), null);

  // 角色与 kind 不匹配：power/logic 不得绑定 ssh-host / chip-uid24。
  for (const [role, kind, extra] of [
    ['power', 'chip-uid24', { uid24: UID24, identitySource: 'chip-uid24' }],
    ['logic', 'ssh-host', { hostRef: 'bench-host-1', hostKeyFingerprint: FINGERPRINT }],
  ]) {
    const result = createStableDeviceId({ role, kind, ...extra });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'bench/identity-mismatch');
    assert.equal(result.reason, 'role-kind-mismatch');
  }

  // parseStableDeviceId 拒绝畸形/路径/非法 canonical。
  for (const value of [
    'bench-v1:serial:usb-serial:COM3',
    'bench-v1:serial:pnp-serial:bad value',
    'bench-v1:probe:usb-mac:aa:bb:cc:dd:ee:01',
    'bench-v1:target:chip-uid24:0123456789ABCDEF01234567',
    'bench-v1:serial:usb-serial:',
    'bench-v1:rtt:usb-mac:AA:BB:CC:DD:EE:01',
    'not-a-stable-id',
    '',
  ]) {
    const parsed = parseStableDeviceId(value);
    assert.equal(parsed.ok, false, `parse 应拒绝 ${JSON.stringify(value)}`);
    assert.ok([BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, BENCH_ERROR_CODES.RTT_NOT_BINDABLE].includes(parsed.code));
  }
});

test('P1 targetId/profileRef：仅 esp32s3 与 stm32u5a5，arm-cortex-m 等拒绝', () => {
  assert.equal(resolveTargetProfile('esp32s3').ok, true);
  assert.equal(resolveTargetProfile('stm32u5a5').ok, true);
  for (const profileRef of ['arm-cortex-m', 'cortex-m4', 'stm32f4x', '', null, undefined]) {
    const result = resolveTargetProfile(profileRef);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'bench/target-profile-unsupported', `应拒绝 ${String(profileRef)}`);
  }

  const esp = resolveTargetId({ profileRef: 'esp32s3', targetId: 'esp32s3:aa:bb:cc:dd:ee:01', verified: true });
  assert.equal(esp.ok, true);
  assert.equal(esp.targetId, `esp32s3:${MAC}`);
  assert.equal(esp.profileRef, 'esp32s3');
  assert.equal(esp.idKind, 'mac');

  const espFromMac = resolveTargetId({ profileRef: 'esp32s3', mac: MAC.toLowerCase(), confirmed: true });
  assert.equal(espFromMac.ok, true);
  assert.equal(espFromMac.targetId, `esp32s3:${MAC}`);

  const u5 = resolveTargetId({ profileRef: 'stm32u5a5', targetId: `stm32u5a5:${UID24.toUpperCase()}`, identityVerified: true });
  assert.equal(u5.ok, true);
  assert.equal(u5.targetId, `stm32u5a5:${UID24}`, 'stm32u5a5 targetId 统一小写 24-hex');
  const u5FromUid = resolveTargetId({ profileRef: 'stm32u5a5', uid24: UID24.toUpperCase(), verified: true });
  assert.equal(u5FromUid.ok, true);
  assert.equal(u5FromUid.targetId, `stm32u5a5:${UID24}`);

  // 目标确认缺失/非严格布尔：全部 fail-closed（P1-1）。
  for (const confirmation of [
    {},
    { verified: undefined },
    { verified: null },
    { verified: 'false' },
    { verified: 'true' },
    { verified: 1 },
    { confirmed: false },
    { verified: true, confirmed: false },
    { identityVerified: 'yes' },
  ]) {
    const result = resolveTargetId({ targetId: `esp32s3:${MAC}`, ...confirmation });
    assert.equal(result.ok, false, JSON.stringify(confirmation));
    assert.equal(result.code, 'bench/target-unverified', JSON.stringify(confirmation));
  }
  // 同时传入一致的 targetId 与 mac：允许；冲突：identity-mismatch。
  const consistentTarget = resolveTargetId({
    targetId: `esp32s3:${MAC}`, mac: MAC.toLowerCase(), verified: true, identityVerified: true, confirmed: true,
  });
  assert.equal(consistentTarget.ok, true);
  const conflictingTarget = resolveTargetId({ targetId: `esp32s3:${MAC}`, mac: MAC_OTHER, verified: true });
  assert.equal(conflictingTarget.ok, false);
  assert.equal(conflictingTarget.code, 'bench/identity-mismatch');
  assert.equal(conflictingTarget.reason, 'conflicting-target-evidence');
  const conflictingUid = resolveTargetId({
    targetId: `stm32u5a5:${UID24}`, uid24: UID24_OTHER, verified: true,
  });
  assert.equal(conflictingUid.code, 'bench/identity-mismatch');
  const conflictingProfiles = resolveTargetId({ targetId: `esp32s3:${MAC}`, uid24: UID24, verified: true });
  assert.equal(conflictingProfiles.code, 'bench/identity-mismatch');

  const targetRejections = [
    [
      { profileRef: 'arm-cortex-m', targetId: 'arm-cortex-m:SERIAL123' },
      'bench/target-profile-unsupported',
    ],
    [
      { profileRef: 'arm-cortex-m', mac: MAC },
      'bench/target-profile-unsupported',
    ],
    [
      { targetId: 'arm-cortex-m:SERIAL123' },
      'bench/target-profile-unsupported',
    ],
    [
      { profileRef: 'esp32s3', targetId: `stm32u5a5:${UID24}`, verified: true },
      'bench/identity-mismatch',
    ],
    [
      { profileRef: 'esp32s3', targetId: null, verified: true },
      'bench/target-unverified',
    ],
    [
      { profileRef: 'esp32s3', targetId: 'esp32s3:bad-mac', verified: true },
      'bench/target-unverified',
    ],
    [
      { profileRef: 'stm32u5a5', targetId: 'stm32u5a5:1234', verified: true },
      'bench/target-unverified',
    ],
    [
      { profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, verified: false },
      'bench/target-unverified',
    ],
    [
      { targetId: 'COM3', verified: true },
      'bench/target-unverified',
    ],
    [
      { targetId: 'esp32s3:\\\\.\\COM3', verified: true },
      'bench/target-unverified',
    ],
  ];
  for (const [input, code] of targetRejections) {
    const result = resolveTargetId(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.code, code, JSON.stringify(input));
  }

  const normalReject = normalizeTargetId('arm-cortex-m:SERIAL123');
  assert.equal(normalReject.code, 'bench/target-profile-unsupported');
  const normalUnverified = normalizeTargetId(`stm32u5a5:${'A'.repeat(23)}`);
  assert.equal(normalUnverified.code, 'bench/target-unverified');
});

test('P1 benchId：纯 JS SHA-256、域分隔编码、>=128bit 与碰撞/重复 target 拒绝', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('明窗').length, 64);
  // SHA-256 边界向量（55/56/64/65 字节、NUL、中文）与 Node crypto 一致由独立复算测试覆盖。
  const baseDeriveInput = {
    projectKey: PROJECT_A,
    profileRef: 'esp32s3',
    targetId: `esp32s3:${MAC}`,
    roles: ['serial', 'probe'],
    verified: true,
  };
  const base = deriveBenchId(baseDeriveInput);
  assert.equal(base.ok, true);
  assert.match(base.benchId, BENCH_ID_PATTERN);
  assert.match(base.benchId, /^bench-[0-9a-f]{32}$/);
  assert.equal(base.hashBits >= 128, true);
  assert.equal(base.benchId.length, 'bench-'.length + 32);
  assert.equal(base.benchId, BASE_BENCH_ID);
  // 默认 salt=0 的标准哈希向量与原始 canonical 结构保持一致。
  const independentCanonical = JSON.stringify([
    'skylight-bench-v1', 1, PROJECT_A, `esp32s3:${MAC}`, ['probe', 'serial'],
  ]);
  const independentDigest = sha256Hex(`skylight-bench-v1\n${independentCanonical}`);
  assert.equal(base.benchId, 'bench-2c4c7eb31597e1b00c522f616fc74e9e');
  assert.equal(base.benchId, `bench-${independentDigest.slice(0, 32)}`);
  assert.equal(base.salt, 0);

  const reordered = deriveBenchId({
    projectKey: PROJECT_A,
    profileRef: 'esp32s3',
    targetId: `esp32s3:${MAC.toLowerCase()}`,
    roles: ['probe', 'serial', 'probe'],
    verified: true,
  });
  assert.equal(reordered.ok, true);
  assert.equal(reordered.benchId, base.benchId, 'role-set 顺序/重复不影响 benchId');

  // salt / collisionNonce：纳入版本化 canonical 输入；默认 0 不改动原向量。
  assert.equal(deriveBenchId({ ...baseDeriveInput, salt: 0 }).benchId, base.benchId);
  assert.equal(deriveBenchIdWithSalt(baseDeriveInput, 0).benchId, base.benchId);
  const saltOne = deriveBenchIdWithSalt(baseDeriveInput, 1);
  assert.equal(saltOne.ok, true);
  assert.equal(saltOne.salt, 1);
  assert.notEqual(saltOne.benchId, base.benchId);
  assert.match(saltOne.benchId, BENCH_ID_PATTERN);
  const hexSalt = deriveBenchId({ ...baseDeriveInput, collisionNonce: '00FF' });
  assert.equal(hexSalt.ok, true);
  assert.equal(hexSalt.salt, 'ff');
  assert.notEqual(hexSalt.benchId, base.benchId);
  assert.equal(deriveBenchId({ ...baseDeriveInput, salt: -1 }).code, 'bench/invalid-bench');
  assert.equal(deriveBenchId({ ...baseDeriveInput, salt: 1.5 }).code, 'bench/invalid-bench');
  assert.equal(deriveBenchId({ ...baseDeriveInput, salt: 'zz' }).code, 'bench/invalid-bench');
  assert.equal(deriveBenchId({ ...baseDeriveInput, salt: -0 }).code, 'bench/invalid-bench');
  assert.equal(deriveBenchId({ ...baseDeriveInput, salt: 1, collisionNonce: 2 }).code, 'bench/invalid-bench');

  const variants = [
    { projectKey: PROJECT_B, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial', 'probe'] },
    { projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC_OTHER}`, roles: ['serial', 'probe'] },
    { projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'] },
    { projectKey: PROJECT_A, profileRef: 'stm32u5a5', targetId: `stm32u5a5:${UID24}`, roles: ['serial', 'probe'] },
  ];
  for (const input of variants) {
    const result = deriveBenchId({ ...input, verified: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.notEqual(result.benchId, base.benchId, JSON.stringify(input));
  }

  // 目标确认缺失不能派生 benchId（P1-1）。
  assert.equal(deriveBenchId({
    projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'],
  }).code, 'bench/target-unverified');
  assert.equal(deriveBenchId({ profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'], verified: true }).code, 'bench/scope-required');
  assert.equal(deriveBenchId({ projectKey: '  ', profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'], verified: true }).code, 'bench/scope-required');
  assert.equal(deriveBenchId({ projectKey: PROJECT_A, profileRef: 'arm-cortex-m', targetId: 'arm-cortex-m:X', roles: ['serial'] }).code, 'bench/target-profile-unsupported');
  assert.equal(deriveBenchId({ projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: null, roles: ['serial'], verified: true }).code, 'bench/target-unverified');
  assert.equal(deriveBenchId({ projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['rtt'], verified: true }).code, 'bench/rtt-not-bindable');
  assert.equal(deriveBenchId({ projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['debug'], verified: true }).code, 'bench/unsupported-binding-role');

  const record = benchRecord({ benchId: base.benchId });
  const verified = verifyBenchId(record);
  assert.equal(verified.ok, true);
  assert.equal(verified.benchId, record.benchId);
  const tampered = verifyBenchId({ ...record, benchId: `bench-${'0'.repeat(32)}` });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'bench/id-collision');
  assert.equal(tampered.reason, 'bench-id-derivation-mismatch');
  // 带 salt 的记录必须把 salt 纳入重新派生。
  const saltedRecord = {
    projectKey: PROJECT_A,
    profileRef: 'esp32s3',
    targetId: `esp32s3:${MAC}`,
    bindings: [{ role: 'serial' }, { role: 'probe' }],
    benchId: saltOne.benchId,
    collisionNonce: 1,
  };
  assert.equal(verifyBenchId(saltedRecord).ok, true);
  assert.equal(verifyBenchId({ ...saltedRecord, collisionNonce: 2 }).code, 'bench/id-collision');

  // 碰撞检测：同 benchId 不同 projectKey/targetId/profileRef/role-set → bench/id-collision，拒绝覆盖。
  const collisionContent = (overrides = {}) => ({
    benchId: base.benchId,
    projectKey: PROJECT_A,
    targetId: `esp32s3:${MAC}`,
    profileRef: 'esp32s3',
    bindings: [{ role: 'serial' }, { role: 'probe' }],
    ...overrides,
  });
  const existing = collisionContent();
  assert.equal(checkBenchIdCollision([existing], collisionContent()).ok, true);
  const collisionCandidates = [
    collisionContent({ projectKey: PROJECT_B }),
    collisionContent({ targetId: `esp32s3:${MAC_OTHER}` }),
    collisionContent({ bindings: [{ role: 'serial' }] }),
    collisionContent({ profileRef: 'stm32u5a5', targetId: `stm32u5a5:${UID24}`, bindings: [{ role: 'logic' }] }),
  ];
  for (const candidate of collisionCandidates) {
    const result = checkBenchIdCollision([existing], candidate);
    assert.equal(result.ok, false, JSON.stringify(candidate));
    assert.equal(result.code, 'bench/id-collision', JSON.stringify(result));
  }
  // 旧反例：同 projectKey/targetId 但 profileRef/roles 不同（用合法派生 ID 构造真实内容）。
  const differingRolesBase = deriveBenchId({
    projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial', 'probe'], verified: true,
  });
  const differingRolesCandidate = collisionContent({
    benchId: differingRolesBase.benchId,
    bindings: [{ role: 'logic' }],
  });
  const differingCollision = checkBenchIdCollision([existing], differingRolesCandidate);
  assert.equal(differingCollision.ok, false);
  assert.equal(differingCollision.code, 'bench/id-collision');

  // 候选 benchId 格式必须先校验（非法格式/大写/未验证存储 ID 一律 fail-closed）。
  for (const badId of ['not-a-bench-id', `bench-${'A'.repeat(32)}`, `bench-${'0'.repeat(31)}`, '', null]) {
    const badCandidate = collisionContent({ benchId: badId });
    const result = checkBenchIdCollision([], badCandidate);
    assert.equal(result.ok, false, JSON.stringify(badId));
    assert.equal(result.code, 'bench/invalid-bench');
    assert.equal(result.reason, 'bench-id-invalid');
  }
  // 候选 benchId 与自身内容派生不一致。
  const mismatchedCandidate = checkBenchIdCollision([], collisionContent({
    benchId: deriveBenchIdWithSalt(baseDeriveInput, 5).benchId,
  }));
  assert.equal(mismatchedCandidate.ok, false);
  assert.equal(mismatchedCandidate.reason, 'candidate-bench-id-derivation-mismatch');
  // 现有记录 benchId 未验证（与记录内容不一致）→ fail-closed。
  const unverifiedExisting = checkBenchIdCollision([collisionContent({ benchId: `bench-${'f'.repeat(32)}` })], collisionContent());
  assert.equal(unverifiedExisting.ok, false);
  assert.equal(unverifiedExisting.code, 'bench/id-collision');
  assert.equal(unverifiedExisting.reason, 'existing-bench-id-unverified');

  // resolveBenchIdCollision：初始 salt=0；无冲突返回默认 ID；幂等；异常现有记录 fail-closed。
  const resolvedFresh = resolveBenchIdCollision(baseDeriveInput, [], 8);
  assert.equal(resolvedFresh.ok, true);
  assert.equal(resolvedFresh.benchId, base.benchId);
  assert.equal(resolvedFresh.salt, 0);
  assert.equal(resolvedFresh.attempts, 1);
  const resolvedIdempotent = resolveBenchIdCollision(baseDeriveInput, [collisionContent()], 8);
  assert.equal(resolvedIdempotent.ok, true);
  assert.equal(resolvedIdempotent.benchId, base.benchId);
  assert.equal(resolvedIdempotent.attempts, 1);
  const resolvedOtherExisting = resolveBenchIdCollision(baseDeriveInput, [collisionContent({
    benchId: deriveBenchId({
      projectKey: PROJECT_B, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'], verified: true,
    }).benchId,
    projectKey: PROJECT_B,
    bindings: [{ role: 'serial' }],
  })], 8);
  assert.equal(resolvedOtherExisting.ok, true);
  assert.equal(resolvedOtherExisting.benchId, base.benchId);
  const resolvedTampered = resolveBenchIdCollision(baseDeriveInput, [collisionContent({ benchId: `bench-${'a'.repeat(32)}` })], 8);
  assert.equal(resolvedTampered.ok, false);
  assert.equal(resolvedTampered.code, 'bench/id-collision');
  assert.equal(resolvedTampered.reason, 'existing-bench-id-unverified');
  assert.equal(resolveBenchIdCollision(baseDeriveInput, [], 0).code, 'bench/invalid-bench');
  assert.equal(resolveBenchIdCollision(baseDeriveInput, [], 1.5).code, 'bench/invalid-bench');
  assert.equal(resolveBenchIdCollision(null, [], 8).code, 'bench/invalid-bench');
  // salt 序列：多个 salt 产生不同 ID，便于碰撞时递增重试。
  const salts = [0, 1, 2, 3].map((salt) => deriveBenchIdWithSalt(baseDeriveInput, salt).benchId);
  assert.equal(new Set(salts).size, 4);

  // 项目内 targetId 唯一：同项目同 target 不同 benchId → bench/duplicate-target。
  const otherId = deriveBenchId({
    projectKey: PROJECT_B, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'], verified: true,
  });
  const duplicate = checkDuplicateTarget(
    {
      benchId: base.benchId,
      projectKey: PROJECT_A,
      targetId: `esp32s3:${MAC}`,
    },
    {
      benchId: otherId.benchId,
      projectKey: PROJECT_A,
      targetId: `esp32s3:${MAC}`,
    },
  );
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'bench/duplicate-target');
  assert.equal(duplicate.reason, 'duplicate-target');
  assert.equal(checkDuplicateTarget(
    { benchId: base.benchId, projectKey: PROJECT_A, targetId: `esp32s3:${MAC}` },
    { benchId: base.benchId, projectKey: PROJECT_A, targetId: `esp32s3:${MAC}` },
  ).ok, true, '同 bench 更新不算重复');
  assert.equal(checkDuplicateTarget(
    { benchId: base.benchId, projectKey: PROJECT_B, targetId: `esp32s3:${MAC}` },
    { benchId: otherId.benchId, projectKey: PROJECT_A, targetId: `esp32s3:${MAC}` },
  ).ok, true, '不同项目的同 target 不被 duplicate-target 拦截（由等价组准入判定物理冲突）');
});

test('P1 expectedRevision 比较模型：不匹配 → bench/revision-conflict', () => {
  assert.equal(compareExpectedRevision(0, 0).ok, true);
  assert.equal(compareExpectedRevision(0, 0).enforced, true);
  assert.equal(compareExpectedRevision(3, 3).ok, true);
  // 写事务门禁：expectedRevision 缺失/空值必须失败，绝不能关闭保护。
  for (const [expected, actual] of [
    [undefined, 3],
    [null, 3],
    [1, 2],
    [0, 1],
    [-1, 0],
    [1.5, 1.5],
    ['1', 1],
    [-0, 0],
    [0, -0],
    [9007199254740993, 9007199254740992],
    [3, 3.5],
    [3, null],
    [3, '3'],
  ]) {
    const result = compareExpectedRevision(expected, actual);
    assert.equal(result.ok, false, `${String(expected)} vs ${String(actual)}`);
    assert.equal(result.code, 'bench/revision-conflict');
    assert.equal(result.enforced, undefined);
  }
  assert.equal(compareExpectedRevision(undefined, 3).reason, 'revision-required');
  assert.equal(compareExpectedRevision(null, 3).reason, 'revision-required');
  assert.equal(compareExpectedRevision(-0, 0).reason, 'invalid-revision');
  assert.equal(compareExpectedRevision(9007199254740993, 9007199254740992).reason, 'invalid-revision');

  // 读路径可选比较：expected 可空，但 actual 仍须为安全非负整数。
  const optional = compareOptionalRevision(undefined, 3);
  assert.equal(optional.ok, true);
  assert.equal(optional.enforced, false);
  assert.equal(compareOptionalRevision(null, 0).ok, true);
  assert.equal(compareOptionalRevision(2, 2).enforced, true);
  for (const [expected, actual] of [
    [undefined, 'not-an-integer'],
    [null, -999],
    [undefined, -0],
    [null, 9007199254740992],
    [2, 3],
    [-0, 0],
    [1.5, 1.5],
  ]) {
    const result = compareOptionalRevision(expected, actual);
    assert.equal(result.ok, false, `${String(expected)} vs ${String(actual)}`);
    assert.equal(result.code, 'bench/revision-conflict');
  }

  // revision 递增与溢出。
  assert.equal(nextRevision(0).revision, 1);
  assert.equal(nextRevision(Number.MAX_SAFE_INTEGER - 1).revision, Number.MAX_SAFE_INTEGER);
  assert.equal(nextRevision(Number.MAX_SAFE_INTEGER).ok, false);
  assert.equal(nextRevision(Number.MAX_SAFE_INTEGER).reason, 'revision-overflow');
  for (const bad of [-1, -0, 1.5, '0', null, undefined, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(nextRevision(bad).ok, false, String(bad));
  }
});

test('P1 Binding schema 正反例：角色/字段一致、SSH 凭据引用、禁私钥口令', () => {
  const powerEvidence = createHostEvidence({
    role: 'power', kind: 'pnp-serial', identitySource: 'emk-pnp-serial', serial: 'emk-77',
  });
  const logicEvidence = createHostEvidence({
    role: 'logic', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC,
  });
  const validBindings = [
    ['serial 不带 probeRef', serialBinding(), serialEvidence()],
    ['probe 可带 probeRef/deviceRef', probeBinding(), macEvidence('probe')],
    [
      'power 绑定 pnp-serial',
      {
        role: 'power',
        stableDeviceId: createStableDeviceId({ role: 'power', hostEvidence: powerEvidence }).stableDeviceId,
        identitySource: 'emk-pnp-serial',
      },
      powerEvidence,
    ],
    [
      'logic 绑定 usb-mac',
      {
        role: 'logic',
        stableDeviceId: createStableDeviceId({ role: 'logic', hostEvidence: logicEvidence }).stableDeviceId,
        identitySource: 'usb-mac',
        deviceRef: `esp32s3:${MAC}`,
      },
      logicEvidence,
    ],
    ['ssh 绑定 hostRef + 指纹 + credentialRef', sshBinding(), sshEvidence()],
    ['ssh 允许 fingerprint 别名字段', sshBinding({ hostKeyFingerprint: undefined, fingerprint: FINGERPRINT }), sshEvidence()],
  ];
  for (const [label, binding, evidence] of validBindings) {
    const result = validateBinding(binding, evidence);
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
    assert.equal(Object.isFrozen(result.binding), true, `${label} 冻结快照`);
    assert.notEqual(result.binding, binding, `${label} 不返回原引用`);
  }

  // 缺少 Host 证据或证据不匹配：fail-closed（P1-1）。
  const noEvidence = validateBinding(serialBinding());
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.code, 'bench/unstable-device-id');
  assert.equal(noEvidence.reason, 'identity-source-not-host-evidence');
  const forgedEvidence = validateBinding(serialBinding(), { ok: true, kind: 'usb-serial', canonical: SERIAL });
  assert.equal(forgedEvidence.ok, false);
  assert.equal(forgedEvidence.reason, 'identity-source-not-host-evidence');
  const mismatchedEvidence = validateBinding(serialBinding(), macEvidence('probe'));
  assert.equal(mismatchedEvidence.ok, false);
  assert.equal(mismatchedEvidence.code, 'bench/identity-mismatch');
  assert.equal(mismatchedEvidence.reason, 'host-evidence-mismatch');

  // P2-1 继承属性与可变别名：原型不干净的绑定拒绝，成功结果与原对象解耦。
  assert.equal(validateBinding(Object.create(sshBinding()), sshEvidence()).code, 'bench/invalid-binding');
  const mutatingSource = serialBinding({ vendorId: '303a', productId: '1001' });
  const validatedSource = validateBinding(mutatingSource, serialEvidence({ vendorId: '303A', productId: '1001' }));
  assert.equal(validatedSource.ok, true);
  const snapshot = { ...validatedSource.binding };
  mutatingSource.identitySource = 'md5-discovery';
  mutatingSource.extra = 'late';
  assert.equal(validatedSource.binding.identitySource, IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL);
  assert.deepEqual({ ...validatedSource.binding }, snapshot);
  assert.equal(validatedSource.binding.extra, undefined);
  assert.equal(validatedSource.binding.vendorId, '303A');
  // SSH 指纹字段在冻结快照中规范化为 token。
  const validatedSsh = validateBinding(sshBinding(), sshEvidence());
  assert.equal(validatedSsh.ok, true);
  assert.equal(validatedSsh.binding.hostKeyFingerprint, `sha256-${'A'.repeat(43)}`);

  const rejections = [
    ['rtt 不可绑定', { ...serialBinding(), role: 'rtt', stableDeviceId: serialId({ role: 'target' }).stableDeviceId }, 'bench/rtt-not-bindable'],
    ['debug 不是可绑定角色', { ...serialBinding(), role: 'debug' }, 'bench/unsupported-binding-role'],
    ['未知角色', { ...serialBinding(), role: 'mystery' }, 'bench/unsupported-binding-role'],
    ['serial 带 probeRef', serialBinding({ probeRef: 'probe-ref-1' }), 'bench/binding-conflict'],
    ['power 带 probeRef', {
      role: 'power',
      stableDeviceId: macId('power').stableDeviceId,
      identitySource: 'usb-mac',
      probeRef: 'probe-ref-1',
    }, 'bench/binding-conflict'],
    ['role 与 stableDeviceId 内嵌角色不一致', serialBinding({ stableDeviceId: macId('probe').stableDeviceId }), 'bench/identity-mismatch'],
    ['power 与 chip-uid24 kind 不匹配', {
      role: 'power',
      stableDeviceId: createStableDeviceId({
        role: 'target', hostEvidence: createHostEvidence({
          role: 'target', kind: 'chip-uid24', identitySource: 'chip-uid24', uid24: UID24,
        }),
      }).stableDeviceId,
      identitySource: 'chip-uid24',
    }, 'bench/identity-mismatch'],
    ['缺失 identitySource', { role: 'serial', stableDeviceId: serialId().stableDeviceId }, 'bench/unstable-device-id'],
    ['禁止来源 pnp-instance', serialBinding({ identitySource: 'pnp-instance' }), 'bench/unstable-device-id'],
    ['未知字段', serialBinding({ extra: 1 }), 'bench/invalid-binding'],
    ['deviceRef 为 arm-cortex-m', probeBinding({ deviceRef: 'arm-cortex-m:SERIAL123' }), 'bench/target-profile-unsupported'],
    ['deviceRef 非法', probeBinding({ deviceRef: 'esp32s3:not-mac' }), 'bench/target-unverified'],
    ['非 SSH 角色带 hostRef', serialBinding({ hostRef: 'bench-host-1' }), 'bench/binding-conflict'],
    ['credentialRef 非字符串', sshBinding({ credentialRef: 42 }), 'bench/invalid-credential-ref'],
    ['credentialRef 非法路径', sshBinding({ credentialRef: 'C:\\Users\\alice\\key' }), 'bench/invalid-credential-ref'],
    ['credentialRef 普通口令 hunter2', sshBinding({ credentialRef: 'hunter2' }), 'bench/invalid-credential-ref'],
    ['credentialRef 旧通用格式', sshBinding({ credentialRef: 'credential-ref-1' }), 'bench/invalid-credential-ref'],
    ['ssh 缺 credentialRef', (() => { const b = sshBinding(); delete b.credentialRef; return b; })(), 'bench/invalid-credential-ref'],
    ['ssh mDNS 候选来源不可进入绑定', sshBinding({ identitySource: 'mdns-discovery' }), 'bench/unstable-device-id'],
    ['ssh 缺 hostRef', sshBinding({ hostRef: undefined }), 'bench/target-unverified'],
    ['ssh 缺指纹', sshBinding({ hostKeyFingerprint: undefined }), 'bench/target-unverified'],
    ['ssh 指纹与稳定 ID 不一致', sshBinding({ hostKeyFingerprint: FINGERPRINT_OTHER }), 'bench/identity-mismatch'],
    ['ssh 指纹非规范低 2 位', sshBinding({ hostKeyFingerprint: `SHA256:${'A'.repeat(42)}B` }), 'bench/unstable-device-id'],
    ['ssh hostRef 与稳定 ID 不一致', sshBinding({ hostRef: 'bench-host-2' }), 'bench/identity-mismatch'],
    ['ssh 指纹格式非法', sshBinding({ hostKeyFingerprint: 'not-a-fingerprint' }), 'bench/unstable-device-id'],
    ['ssh privateKey 字段', sshBinding({ privateKey: 'x' }), 'bench/secret-field-forbidden'],
    ['ssh password 字段', sshBinding({ password: 'x' }), 'bench/secret-field-forbidden'],
    ['ssh passphrase 字段', sshBinding({ passphrase: 'x' }), 'bench/secret-field-forbidden'],
  ];
  for (const [label, binding, code] of rejections) {
    if (binding.hostRef === undefined && label === 'ssh 缺 hostRef') delete binding.hostRef;
    if (binding.hostKeyFingerprint === undefined && label === 'ssh 缺指纹') delete binding.hostKeyFingerprint;
    const result = validateBinding(binding);
    assert.equal(result.ok, false, `${label} 应被拒绝`);
    assert.equal(result.code, code, `${label}: ${JSON.stringify(result)}`);
  }

  // 私钥块值本身（不是字段名）也被拒绝；嵌套/非枚举自有键同样扫描。
  const keyMaterial = ['-----BEGIN', 'PRIVATE KEY-----', 'fake-body', '-----END', 'PRIVATE KEY-----'].join(' ');
  const secretBlock = forbiddenSecretFailure({ note: keyMaterial }, 'binding');
  assert.equal(secretBlock.code, 'bench/secret-field-forbidden');
  assert.equal(forbiddenSecretFailure({ ...sshBinding(), nested: { privateKey: 'x' } }, 'binding').code, 'bench/secret-field-forbidden');
  const hiddenSecret = {};
  Object.defineProperty(hiddenSecret, 'password', { value: 'x', enumerable: false });
  assert.equal(forbiddenSecretFailure(hiddenSecret, 'binding').code, 'bench/secret-field-forbidden');

  // bindings 数组：重复 role / stableDeviceId → bench/duplicate-binding；返回冻结深拷贝。
  const validArray = validateBindings(
    [serialBinding(), probeBinding(), sshBinding()],
    [serialEvidence(), macEvidence('probe'), sshEvidence()],
  );
  assert.equal(validArray.ok, true);
  assert.equal(Object.isFrozen(validArray.bindings), true);
  assert.equal(Object.isFrozen(validArray.bindings[0]), true);
  const duplicateRole = validateBindings([serialBinding(), serialBinding()]);
  assert.equal(duplicateRole.ok, false);
  assert.equal(duplicateRole.code, 'bench/duplicate-binding');
  assert.equal(duplicateRole.reason, 'duplicate-binding-role');
  const duplicateRoleEvidence = validateBindings([serialBinding(), serialBinding()], [serialEvidence()]);
  assert.equal(duplicateRoleEvidence.code, 'bench/duplicate-binding');
  const duplicateStable = validateBindings(
    [serialBinding(), serialBinding({ role: 'power', stableDeviceId: serialId().stableDeviceId })],
    [serialEvidence()],
  );
  assert.equal(duplicateStable.code, 'bench/duplicate-binding');
  assert.equal(validateBindings('not-array').code, 'bench/invalid-binding');
  const sourceArray = [serialBinding()];
  const clonedArray = validateBindings(sourceArray, serialEvidence());
  assert.equal(clonedArray.ok, true);
  assert.notEqual(clonedArray.bindings, sourceArray);
  assert.notEqual(clonedArray.bindings[0], sourceArray[0]);
  sourceArray[0].extra = true;
  assert.equal(clonedArray.bindings[0].extra, undefined);
});

test('P1 Bench 记录 schema 正反例：角色唯一、revision 非负整数、profile 限制', () => {
  const valid = benchRecord();
  const validResult = validateBenchRecord(valid, [serialEvidence(), macEvidence('probe')]);
  assert.equal(validResult.ok, true, JSON.stringify(validResult));
  assert.equal(validResult.target.targetId, `esp32s3:${MAC}`);
  assert.equal(Object.isFrozen(validResult.bench), true);
  assert.notEqual(validResult.bench, valid);
  assert.equal(Object.isFrozen(validResult.bench.bindings), true);

  const validU5 = benchRecord({
    profileRef: 'stm32u5a5',
    targetId: `stm32u5a5:${UID24}`,
    bindings: [
      serialBinding(),
      {
        role: 'probe',
        stableDeviceId: macId('probe', { mac: MAC_OTHER }).stableDeviceId,
        identitySource: 'usb-mac',
        probeRef: 'probe-ref-2',
      },
    ],
  });
  assert.equal(validateBenchRecord(validU5, [serialEvidence(), macEvidence('probe', { mac: MAC_OTHER })]).ok, true);

  const emptyBindings = benchRecord({ bindings: [] });
  assert.equal(validateBenchRecord(emptyBindings).ok, true, '允许尚无绑定的 bench 记录（role-set 为空）');

  const rejections = [
    ['profileRef arm-cortex-m', benchRecord({ profileRef: 'arm-cortex-m', targetId: 'arm-cortex-m:X', bindings: [] }), 'bench/target-profile-unsupported'],
    ['profileRef 与 targetId 不一致', benchRecord({ profileRef: 'stm32u5a5' }), 'bench/identity-mismatch'],
    ['projectKey 空白', benchRecord({ projectKey: '   ' }), 'bench/scope-required'],
    ['projectKey 保留名', benchRecord({ projectKey: '__proto__' }), 'bench/scope-required'],
    ['benchId 形状非法', benchRecord({ benchId: 'bench-XYZ' }), 'bench/invalid-bench'],
    ['alias 空白', benchRecord({ alias: '' }), 'bench/invalid-bench'],
    ['alias 首尾空白', benchRecord({ alias: ' bench ' }), 'bench/invalid-bench'],
    ['alias C1 控制字符', benchRecord({ alias: 'A\u0085B' }), 'bench/invalid-bench'],
    ['alias 双向控制符', benchRecord({ alias: 'A\u202eB' }), 'bench/invalid-bench'],
    ['alias 双向隔离符', benchRecord({ alias: 'A\u2066B' }), 'bench/invalid-bench'],
    ['bindingRevision 负数', benchRecord({ bindingRevision: -1 }), 'bench/invalid-bench'],
    ['bindingRevision 非整数', benchRecord({ bindingRevision: 1.5 }), 'bench/invalid-bench'],
    ['bindingRevision 字符串', benchRecord({ bindingRevision: '0' }), 'bench/invalid-bench'],
    ['bindingRevision 负零', benchRecord({ bindingRevision: -0 }), 'bench/invalid-bench'],
    ['bindingRevision 非安全整数', benchRecord({ bindingRevision: 9007199254740993 }), 'bench/invalid-bench'],
    ['重复 role binding', benchRecord({ bindings: [serialBinding(), serialBinding()] }), 'bench/duplicate-binding'],
    ['bindings 非数组', benchRecord({ bindings: 'x' }), 'bench/invalid-binding'],
    ['保留私钥字段', benchRecord({ privateKey: 'x' }), 'bench/secret-field-forbidden'],
    ['未知字段', benchRecord({ extra: true }), 'bench/invalid-bench'],
    ['绑定内 arm deviceRef', benchRecord({ bindings: [probeBinding({ deviceRef: 'arm-cortex-m:X' })] }), 'bench/target-profile-unsupported'],
  ];
  for (const [label, record, code] of rejections) {
    const result = validateBenchRecord(record, [serialEvidence(), macEvidence('probe')]);
    assert.equal(result.ok, false, `${label} 应被拒绝`);
    assert.equal(result.code, code, `${label}: ${JSON.stringify(result)}`);
  }

  // 字段缺失最终仍返回稳定的 bench 冲突码（不抛异常）。
  const missing = { ...valid };
  delete missing.projectKey;
  assert.equal(validateBenchRecord(missing, [serialEvidence(), macEvidence('probe')]).code, 'bench/invalid-bench');
  delete missing.benchId;
  missing.projectKey = '';
  assert.equal(validateBenchRecord(missing, [serialEvidence(), macEvidence('probe')]).code, 'bench/invalid-bench');

  // P2-1 原型不干净的 bench 记录拒绝。
  assert.equal(validateBenchRecord(Object.create(valid), [serialEvidence(), macEvidence('probe')]).code, 'bench/invalid-bench');
  // P3-2 alias 控制字符检查。
  assert.equal(benchAliasProblem('A\u0085B'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u202eB'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u2066B'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u2069B'), 'alias-invalid');
  assert.equal(benchAliasProblem('normal-alias'), null);
});

test('P1 物理等价组：同设备多接口/别名同组，不同物理单元键不同，角色区分共享等价', () => {
  const serialUnitEvidence = serialEvidence({ vendorId: '303A', productId: '1001', containerId: CONTAINER });
  const probeUnitEvidence = macEvidence('probe', { containerId: CONTAINER });
  const targetUnitEvidence = macEvidence('target', { mac: MAC });
  const unitClues = [
    { hostEvidence: serialUnitEvidence },
    { hostEvidence: probeUnitEvidence },
    { hostEvidence: targetUnitEvidence, pnpParent: PNP_PARENT },
  ];
  const full = equivalenceKeys(unitClues);
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.equal(full.scope, 'local');
  assert.equal(full.keys.length, 3, '位置型 pnpParent 不得进入共享等价键');
  assert.ok(full.keys.some((key) => key === `${EQUIVALENCE_KEY_PREFIX}:local:serial:303A:1001:${SERIAL}`));
  assert.ok(full.keys.some((key) => key === `${EQUIVALENCE_KEY_PREFIX}:local:mac:${MAC}`));
  assert.ok(full.keys.some((key) => key === `${EQUIVALENCE_KEY_PREFIX}:local:container:${CONTAINER.slice(1, -1).toUpperCase()}`));
  assert.equal(full.keys.some((key) => key.includes('pnp-parent')), false);
  assert.match(full.ownershipKey, new RegExp(`^${OWNERSHIP_KEY_PREFIX}:[0-9a-f]{32}$`));
  assert.equal(full.ownershipKey.length, OWNERSHIP_KEY_PREFIX.length + 1 + 32);
  assert.equal(full.canonicalKey, full.ownershipKey);
  assert.equal(Object.isFrozen(full), true);
  assert.equal(Object.isFrozen(full.keys), true);

  // 顺序无关 + 重复线索去重。
  const reordered = equivalenceKeys([...unitClues].reverse());
  const duplicated = equivalenceKeys([...unitClues, unitClues[0]]);
  assert.deepEqual(reordered.keys, full.keys);
  assert.equal(reordered.ownershipKey, full.ownershipKey);
  assert.deepEqual(duplicated.keys, full.keys);
  assert.equal(duplicated.ownershipKey, full.ownershipKey);

  const canonical = canonicalOwnershipKey(unitClues);
  assert.equal(canonical.ok, true);
  assert.equal(canonical.ownershipKey, full.ownershipKey);
  assert.deepEqual(canonical.keys, full.keys);

  // 同一组所有权键：CDC serial + WinUSB 容器 + PnP 父段拆在不同接口线索里，合并后得到同一组。
  const splitA = [
    { hostEvidence: serialUnitEvidence },
    { hostEvidence: macEvidence('probe', { mac: MAC, containerId: CONTAINER }), pnpParent: PNP_PARENT },
  ];
  const splitB = [
    { hostEvidence: macEvidence('target', { mac: MAC.toLowerCase() }), pnpParent: PNP_PARENT },
    { containerId: CONTAINER },
    { hostEvidence: serialEvidence({ vendorId: '303A', productId: '1001' }) },
  ];
  const eqA = equivalenceKeys(splitA);
  const eqB = equivalenceKeys(splitB);
  assert.equal(eqA.ok, true);
  assert.equal(eqB.ok, true);
  assert.deepEqual(eqA.keys, eqB.keys);
  assert.equal(eqA.ownershipKey, eqB.ownershipKey);

  // ESP 同 MAC 的探针角色与目标角色：ID 角色字段不同但共享同一物理等价关系。
  const probeId = macId('probe');
  const targetId = macId('target');
  assert.notEqual(probeId.stableDeviceId, targetId.stableDeviceId, '角色字段明确区分 probe/target');
  const probeEq = equivalenceKeys([probeId]);
  const targetEq = equivalenceKeys([targetId]);
  assert.equal(probeEq.ok, true);
  assert.equal(targetEq.ok, true);
  assert.deepEqual(probeEq.keys, targetEq.keys);
  assert.equal(probeEq.ownershipKey, targetEq.ownershipKey);
  const probeViaStable = equivalenceKeys([{ stableDeviceId: probeId.stableDeviceId, hostEvidence: probeId.hostEvidence }]);
  const targetViaStable = equivalenceKeys([{ stableDeviceId: targetId.stableDeviceId, hostEvidence: targetId.hostEvidence }]);
  assert.equal(probeViaStable.ok, true);
  assert.equal(targetViaStable.ok, true);
  assert.equal(probeViaStable.ownershipKey, targetViaStable.ownershipKey, '显式角色 ID 也归入同一物理等价组');

  // P3-1：仅提供 identitySource（无显式 kind）时，Host 证据下的 kind 推断仍可用。
  const inferredSourceClue = [{
    identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL,
    hostEvidence: serialEvidence({ vendorId: '303A', productId: '1001' }),
  }];
  const inferredSourceEq = equivalenceKeys(inferredSourceClue);
  assert.equal(inferredSourceEq.ok, true, JSON.stringify(inferredSourceEq));
  assert.ok(inferredSourceEq.keys.includes(`${EQUIVALENCE_KEY_PREFIX}:local:serial:303A:1001:${SERIAL}`));
  // SOURCE_TO_KIND 必须是对象映射（旧 flatMap 数组导致字符串索引失效）：
  // 仅有 pnp-serial-verified 来源的线索应推断出 pnp-serial，而不是误报 kind 错配。
  const pnpSourceInference = equivalenceKeys([{
    identitySource: 'pnp-serial-verified',
    serial: 'ab-12',
  }]);
  assert.equal(pnpSourceInference.ok, false);
  assert.equal(pnpSourceInference.code, 'bench/unstable-device-id');
  assert.equal(pnpSourceInference.reason, 'identity-source-not-host-evidence');
  // Host 证据对象本身可直接作为线索；Host 派生结果也可直接作为线索。
  const directEvidenceClue = equivalenceKeys([serialEvidence({ vendorId: '303A', productId: '1001' })]);
  assert.equal(directEvidenceClue.ok, true, JSON.stringify(directEvidenceClue));
  assert.ok(directEvidenceClue.keys.includes(`${EQUIVALENCE_KEY_PREFIX}:local:serial:303A:1001:${SERIAL}`));
  const directResultClue = equivalenceKeys([serialId({ vendorId: '303A', productId: '1001' })]);
  assert.equal(directResultClue.ownershipKey, directEvidenceClue.ownershipKey);
  // 线索上的 VID/PID 与 Host 证据冲突必须拒绝；Host 证据缺少 VID/PID 时可由线索补充。
  const conflictVidClue = equivalenceKeys([{
    hostEvidence: serialEvidence({ vendorId: '1111', productId: '2222' }),
    vendorId: '3333', productId: '4444',
  }]);
  assert.equal(conflictVidClue.ok, false);
  assert.equal(conflictVidClue.code, 'bench/identity-mismatch');
  const supplementedVidClue = equivalenceKeys([{
    hostEvidence: serialEvidence(),
    vendorId: '303A', productId: '1001',
  }]);
  assert.equal(supplementedVidClue.ok, true);
  assert.ok(supplementedVidClue.keys.includes(`${EQUIVALENCE_KEY_PREFIX}:local:serial:303A:1001:${SERIAL}`));

  // VID/PID 不同 → 同 serial 不得同组；缺失 VID/PID 不与已知 VID/PID 合并。
  const cloneVidA = equivalenceKeys([{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL', vendorId: '1111', productId: '2222' }) }]);
  const cloneVidB = equivalenceKeys([{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL', vendorId: '3333', productId: '4444' }) }]);
  assert.equal(cloneVidA.ok, true);
  assert.equal(cloneVidB.ok, true);
  assert.notEqual(cloneVidA.ownershipKey, cloneVidB.ownershipKey);
  for (const key of cloneVidA.keys) assert.equal(cloneVidB.keys.includes(key), false, `VID/PID 不同却共享键 ${key}`);
  const cloneNoVid = equivalenceKeys([{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL' }) }]);
  assert.equal(cloneNoVid.ok, true);
  assert.notEqual(cloneNoVid.ownershipKey, cloneVidA.ownershipKey);
  for (const key of cloneNoVid.keys) assert.equal(cloneVidA.keys.includes(key), false, '缺失 VID/PID 不得与已知 VID/PID 合并');

  // 不同物理单元：不同 MAC / serial / container → 键集合与主键均不同。
  const other = equivalenceKeys([
    { hostEvidence: serialEvidence({ serial: 'ZZZ999', containerId: CONTAINER_OTHER }) },
    { hostEvidence: macEvidence('probe', { mac: MAC_OTHER, containerId: CONTAINER_OTHER }) },
  ]);
  assert.equal(other.ok, true);
  assert.notEqual(other.ownershipKey, full.ownershipKey);
  for (const key of other.keys) assert.equal(full.keys.includes(key), false, `键重叠：${key}`);

  // 非法线索：缺来源 serial、路径回退、空容器、无别名、空清单、秘密字段、自报来源。
  const clueRejections = [
    [[{ serial: 'ABC123' }], 'bench/unstable-device-id', 'identity-source-required'],
    [[{ kind: 'usb-serial', serial: 'COM3', identitySource: 'usb-descriptor-serial' }], 'bench/unstable-device-id', 'locator-or-path'],
    [[{ containerId: 'not-a-guid' }], 'bench/unstable-device-id', 'invalid-container-id'],
    [[{ role: 'probe' }], 'bench/unstable-device-id', 'clue-has-no-alias'],
    [[], 'bench/unstable-device-id', 'clues-required'],
    [[{ containerId: CONTAINER, privateKey: 'x' }], 'bench/secret-field-forbidden', 'secret-field-forbidden'],
    [[{ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ABC123' }], 'bench/unstable-device-id', 'identity-source-not-host-evidence'],
    [[{ stableDeviceId: serialId().stableDeviceId }], 'bench/unstable-device-id', 'identity-source-not-host-evidence'],
    [[{ hostEvidence: { ok: true, kind: 'usb-serial', canonical: SERIAL } }], 'bench/unstable-device-id', 'identity-source-not-host-evidence'],
  ];
  for (const [clues, code, reason] of clueRejections) {
    const result = equivalenceKeys(clues);
    assert.equal(result.ok, false, JSON.stringify(clues));
    assert.equal(result.code, code);
    assert.equal(result.reason, reason);
  }

  // P1-2 同一线索同时携带冲突 stableDeviceId 与 raw serial / 两个不同 serial → identity-mismatch。
  const conflictingClue = {
    stableDeviceId: 'bench-v1:serial:usb-serial:DISPLAYED-ALPHA',
    hostEvidence: serialEvidence({ serial: 'DISPLAYED-ALPHA' }),
    serial: 'DISPLAYED-BETA',
  };
  const conflictingEq = equivalenceKeys([conflictingClue]);
  assert.equal(conflictingEq.ok, false);
  assert.equal(conflictingEq.code, 'bench/identity-mismatch');
  assert.equal(conflictingEq.reason, 'conflicting-clue-identifiers');
  const twoSerialsClue = {
    hostEvidence: serialEvidence({ serial: 'DISPLAYED-ALPHA' }),
    serial: 'DISPLAYED-ALPHA',
    value: 'DISPLAYED-BETA',
  };
  assert.equal(equivalenceKeys([twoSerialsClue]).code, 'bench/identity-mismatch');
  const stableConflictClue = {
    stableDeviceId: serialId({ serial: 'OTHER-SERIAL' }).stableDeviceId,
    hostEvidence: serialEvidence({ serial: 'DISPLAYED-ALPHA' }),
  };
  assert.equal(equivalenceKeys([stableConflictClue]).code, 'bench/identity-mismatch');

  // P1-2 位置型 pnpParent/根集线器路径不得合并不同板卡。
  const behindHubA = [{ hostEvidence: serialEvidence({ serial: 'BOARD-A' }), pnpParent: ROOT_HUB_PARENT }];
  const behindHubB = [{ hostEvidence: serialEvidence({ serial: 'BOARD-B' }), pnpParent: ROOT_HUB_PARENT }];
  assert.equal(equivalenceKeys(behindHubA).ok, true);
  assert.equal(equivalenceKeys(behindHubB).ok, true);
  assert.notEqual(equivalenceKeys(behindHubA).ownershipKey, equivalenceKeys(behindHubB).ownershipKey);
  const hubVerdict = ownershipConflictVerdict({
    existing: behindHubA, candidate: behindHubB,
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(hubVerdict.ok, true);
  assert.equal(hubVerdict.overlap, false);

  // P1-2 预计算等价键不得绕过校验：伪造对象/空 keys 一律 fail-closed。
  const forgedResult = { ok: true, scope: 'local', keys: [] };
  const forgedVerdict = ownershipConflictVerdict({
    existing: forgedResult, candidate: forgedResult,
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(forgedVerdict.ok, false);
  assert.equal(forgedVerdict.code, 'bench/unstable-device-id');
  assert.equal(forgedVerdict.reason, 'equivalence-result-invalid');
  const forgedKeys = { ok: true, scope: 'local', keys: [], canonicalKey: 'x', ownershipKey: 'x' };
  assert.equal(ownershipConflictVerdict({
    existing: forgedKeys, candidate: forgedKeys,
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  }).code, 'bench/unstable-device-id');
  // 真实结果可以用，且内部键/所有权摘要会被重新校验。
  const genuineLeft = equivalenceKeys([{ hostEvidence: serialEvidence() }]);
  const genuineRight = equivalenceKeys([{ hostEvidence: serialEvidence() }]);
  const genuineVerdict = ownershipConflictVerdict({
    existing: genuineLeft, candidate: genuineRight,
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(genuineVerdict.ok, false);
  assert.equal(genuineVerdict.code, 'bench/device-already-bound');
  const clonedGenuine = { ...genuineLeft };
  assert.equal(ownershipConflictVerdict({
    existing: clonedGenuine, candidate: clonedGenuine,
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  }).code, 'bench/unstable-device-id', '解冻/复制后的预计算对象失去品牌');
});

test('P1 跨项目等价别名冲突：任一等价别名命中同一等价组即判冲突，主机作用域隔离远端外设', () => {
  const existingClues = [
    { hostEvidence: serialEvidence({ containerId: CONTAINER }) },
    { hostEvidence: macEvidence('probe', { mac: MAC, containerId: CONTAINER }) },
  ];
  // 用任一别名（containerId / MAC / serial / 显式 stableDeviceId）跨项目查询。
  const candidateAliasCases = [
    [{ containerId: CONTAINER }],
    [{ hostEvidence: macEvidence('probe', { mac: MAC.toLowerCase() }) }],
    [{ hostEvidence: serialEvidence() }],
    [{ stableDeviceId: serialId().stableDeviceId, hostEvidence: serialEvidence() }],
  ];
  for (const candidateClues of candidateAliasCases) {
    const conflict = ownershipConflictVerdict({
      existing: existingClues,
      candidate: candidateClues,
      existingProjectKey: PROJECT_A,
      candidateProjectKey: PROJECT_B,
      existingBenchId: 'bench-a',
      candidateBenchId: 'bench-b',
    });
    assert.equal(conflict.ok, false, JSON.stringify(candidateClues));
    assert.equal(conflict.code, 'bench/device-already-bound', JSON.stringify(candidateClues));
    assert.equal(conflict.reason, 'device-already-bound');
    assert.ok(conflict.details.sharedKeys.length > 0);
  }

  // 同项目同一 bench 的等价别名不冲突；同项目不同 bench → binding-conflict。
  const sameBench = ownershipConflictVerdict({
    existing: existingClues,
    candidate: [{ containerId: CONTAINER }],
    existingProjectKey: PROJECT_A,
    candidateProjectKey: PROJECT_A,
    existingBenchId: 'bench-a',
    candidateBenchId: 'bench-a',
  });
  assert.equal(sameBench.ok, true);
  assert.equal(sameBench.overlap, true);
  const otherBench = ownershipConflictVerdict({
    existing: existingClues,
    candidate: [{ containerId: CONTAINER }],
    existingProjectKey: PROJECT_A,
    candidateProjectKey: PROJECT_A,
    existingBenchId: 'bench-a',
    candidateBenchId: 'bench-b',
  });
  assert.equal(otherBench.ok, false);
  assert.equal(otherBench.code, 'bench/binding-conflict');

  // 不同物理单元不冲突。
  const disjoint = ownershipConflictVerdict({
    existing: existingClues,
    candidate: [{ containerId: CONTAINER_OTHER }],
    existingProjectKey: PROJECT_A,
    candidateProjectKey: PROJECT_B,
  });
  assert.equal(disjoint.ok, true);
  assert.equal(disjoint.overlap, false);

  // 缺失 projectKey → scope-required。
  const noScope = ownershipConflictVerdict({
    existing: existingClues,
    candidate: [{ containerId: CONTAINER }],
    existingProjectKey: '',
    candidateProjectKey: PROJECT_B,
  });
  assert.equal(noScope.code, 'bench/scope-required');

  // 远端 SSH 主机外设归该主机 + 主机密钥指纹：同 serial 本机 vs 远端不混同；
  // 同 hostRef 不同指纹不得得到相同所有权键（P1-2 / P2-2）。
  const localClues = [{ hostEvidence: serialEvidence() }];
  const remoteClues = [{
    hostEvidence: serialEvidence(),
    executionHostRef: 'remote-lab-1',
    hostKeyFingerprint: FINGERPRINT,
  }];
  const localEq = equivalenceKeys(localClues);
  const remoteEq = equivalenceKeys(remoteClues);
  assert.equal(localEq.ok, true);
  assert.equal(remoteEq.ok, true);
  assert.equal(localEq.scope, 'local');
  assert.match(remoteEq.scope, /^ssh:remote-lab-1:[0-9a-f]{32}$/u);
  assert.notEqual(localEq.ownershipKey, remoteEq.ownershipKey);
  for (const key of localEq.keys) assert.equal(remoteEq.keys.includes(key), false);
  const isolated = ownershipConflictVerdict({
    existing: localClues,
    candidate: remoteClues,
    existingProjectKey: PROJECT_A,
    candidateProjectKey: PROJECT_B,
  });
  assert.equal(isolated.ok, true);
  assert.equal(isolated.overlap, false);
  assert.equal(isolated.sameScope, false);

  const remoteSameHost = [{
    hostEvidence: serialEvidence(),
    executionHostRef: 'remote-lab-1',
    hostKeyFingerprint: FINGERPRINT,
  }];
  const remoteConflict = ownershipConflictVerdict({
    existing: remoteClues,
    candidate: remoteSameHost,
    existingProjectKey: PROJECT_A,
    candidateProjectKey: PROJECT_B,
  });
  assert.equal(remoteConflict.ok, false);
  assert.equal(remoteConflict.code, 'bench/device-already-bound');
  assert.equal(remoteConflict.details.scope, remoteEq.scope);

  // 同 hostRef 不同主机密钥指纹：完全隔离，所有权键不同。
  const remoteOtherFingerprint = [{
    hostEvidence: serialEvidence(),
    executionHostRef: 'remote-lab-1',
    hostKeyFingerprint: FINGERPRINT_OTHER,
  }];
  const remoteOtherEq = equivalenceKeys(remoteOtherFingerprint);
  assert.equal(remoteOtherEq.ok, true);
  assert.notEqual(remoteOtherEq.scope, remoteEq.scope);
  assert.notEqual(remoteOtherEq.ownershipKey, remoteEq.ownershipKey);
  for (const key of remoteEq.keys) assert.equal(remoteOtherEq.keys.includes(key), false);
  const remoteFingerprintIsolated = ownershipConflictVerdict({
    existing: remoteClues,
    candidate: remoteOtherFingerprint,
    existingProjectKey: PROJECT_A,
    candidateProjectKey: PROJECT_B,
  });
  assert.equal(remoteFingerprintIsolated.ok, true);
  assert.equal(remoteFingerprintIsolated.overlap, false);
  assert.equal(remoteFingerprintIsolated.sameScope, false);

  // 远端缺少主机密钥指纹 → fail-closed（不能忽略主机身份）。
  const remoteNoFingerprint = equivalenceKeys([{
    hostEvidence: serialEvidence(),
    executionHostRef: 'remote-lab-1',
  }]);
  assert.equal(remoteNoFingerprint.ok, false);
  assert.equal(remoteNoFingerprint.code, 'bench/identity-mismatch');
  assert.equal(remoteNoFingerprint.reason, 'remote-host-key-required');

  // 同一等价组里混入本机与远端线索 → identity-mismatch（禁止混同）。
  const mixed = equivalenceKeys([
    { hostEvidence: serialEvidence() },
    { hostEvidence: serialEvidence(), executionHostRef: 'remote-lab-1', hostKeyFingerprint: FINGERPRINT },
  ]);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.code, 'bench/identity-mismatch');
  assert.equal(mixed.reason, 'mixed-host-scope');

  // 同一远端 hostRef 不同指纹混在同一组 → identity-mismatch。
  const mixedFingerprints = equivalenceKeys([
    { hostEvidence: serialEvidence(), executionHostRef: 'remote-lab-1', hostKeyFingerprint: FINGERPRINT },
    { hostEvidence: serialEvidence(), executionHostRef: 'remote-lab-1', hostKeyFingerprint: FINGERPRINT_OTHER },
  ]);
  assert.equal(mixedFingerprints.ok, false);
  assert.equal(mixedFingerprints.reason, 'mixed-host-scope');

  // 远端外设与 SSH 主机本身身份分离：ssh-host 身份不等同远端主机上的外设 serial。
  const sshEq = equivalenceKeys([sshId()]);
  const remoteSerialEq = equivalenceKeys([{
    hostEvidence: serialEvidence(),
    executionHostRef: 'remote-lab-1',
    hostKeyFingerprint: FINGERPRINT,
  }]);
  assert.equal(sshEq.ok, true);
  assert.equal(remoteSerialEq.ok, true);
  assert.notEqual(sshEq.ownershipKey, remoteSerialEq.ownershipKey);
});

test('P1 RTT 派生四条件真值表：仅全真可用，其余回落并带原因与依赖项', () => {
  const combos = [];
  for (const probeProtocolSupportsRtt of [false, true]) {
    for (const debugSessionActive of [false, true]) {
      for (const targetVerified of [false, true]) {
        for (const controlBlockFound of [false, true]) {
          combos.push({ probeProtocolSupportsRtt, debugSessionActive, targetVerified, controlBlockFound });
        }
      }
    }
  }
  assert.equal(combos.length, 16);
  for (const combo of combos) {
    const result = deriveRttChannel({ ...combo, debugSessionRef: 'debug-session-1', targetRef: 'target-1' });
    const expectAvailable = combo.probeProtocolSupportsRtt && combo.debugSessionActive
      && combo.targetVerified && combo.controlBlockFound;
    assert.equal(result.channel, 'rtt');
    assert.equal(result.bound, false);
    assert.equal(result.bindable, false);
    assert.equal(result.derived, true);
    assert.equal(result.identityStatus, 'unbound');
    assert.equal(result.available, expectAvailable, JSON.stringify(combo));
    assert.deepEqual(result.dependsOn, { debugSessionRef: 'debug-session-1', targetRef: 'target-1' });
    assert.equal(channelCardProblem(result), null);
    if (expectAvailable) {
      assert.equal(result.status, 'online');
      assert.equal(result.liveState, 'verified-online');
      assert.ok(result.verifiedCapabilities.includes('rtt'));
      assert.equal(result.unverifiedCapabilities.length, 0);
      assert.ok(result.availableActions.length > 0);
      assert.equal(result.reason, 'rtt-online');
    } else {
      assert.ok(['offline', 'unverified'].includes(result.status));
      assert.equal(result.verifiedCapabilities.includes('rtt'), false);
      assert.ok(result.unverifiedCapabilities.includes('rtt'));
      assert.equal(result.availableActions.length, 0);
      assert.ok(result.preconditions.length > 0);
      if (!combo.probeProtocolSupportsRtt) assert.equal(result.reason, 'probe-capability-missing');
      else if (!combo.debugSessionActive) assert.equal(result.reason, 'probe-capability-only');
      else if (!combo.targetVerified) assert.equal(result.reason, 'target-unverified');
      else assert.equal(result.reason, 'control-block-not-found');
    }
  }

  // 会话断开 / 目标复位 / 控制块失效：状态自动回落（纯函数无状态）。
  const onlineInput = {
    probeProtocolSupportsRtt: true,
    debugSessionActive: true,
    targetVerified: true,
    controlBlockFound: true,
    debugSessionRef: 'debug-session-1',
    targetRef: 'target-1',
  };
  assert.equal(deriveRttChannel(onlineInput).status, 'online');
  const disconnected = deriveRttChannel({ ...onlineInput, debugSessionActive: false });
  assert.equal(disconnected.available, false);
  assert.equal(disconnected.status, 'offline');
  assert.equal(disconnected.reason, 'probe-capability-only');
  const reset = deriveRttChannel({ ...onlineInput, targetVerified: false });
  assert.equal(reset.available, false);
  assert.equal(reset.status, 'unverified');
  assert.equal(reset.reason, 'target-unverified');
  const controlLost = deriveRttChannel({ ...onlineInput, controlBlockFound: false });
  assert.equal(controlLost.available, false);
  assert.equal(controlLost.status, 'unverified');
  assert.equal(controlLost.reason, 'control-block-not-found');
  assert.equal(deriveRttChannel({ ...onlineInput, probeProtocolSupportsRtt: false }).reason, 'probe-capability-missing');

  // P1-3 反例：缺失依赖引用、非严格布尔、复位/冲突信号、null/原始值。
  const missingRefs = deriveRttChannel({
    probeProtocolSupportsRtt: true, debugSessionActive: true, targetVerified: true, controlBlockFound: true,
  });
  assert.equal(missingRefs.available, false);
  assert.notEqual(missingRefs.status, 'online');
  assert.equal(missingRefs.verifiedCapabilities.length, 0);
  assert.equal(missingRefs.availableActions.length, 0);
  assert.equal(missingRefs.reason, 'debug-session-ref-required');
  assert.equal(channelCardProblem(missingRefs), null);
  const missingTargetRef = deriveRttChannel({ ...onlineInput, targetRef: null });
  assert.equal(missingTargetRef.available, false);
  assert.equal(missingTargetRef.reason, 'target-ref-required');
  assert.equal(missingTargetRef.availableActions.length, 0);
  assert.equal(channelCardProblem(missingTargetRef), null);
  const emptyRefs = deriveRttChannel({ ...onlineInput, debugSessionRef: '   ', targetRef: '' });
  assert.equal(emptyRefs.available, false);
  assert.equal(emptyRefs.verifiedCapabilities.length, 0);

  const unknownTruthy = deriveRttChannel({
    probeProtocolSupportsRtt: 'yes', debugSessionActive: true, targetVerified: true, controlBlockFound: true,
    debugSessionRef: 'debug-session-1', targetRef: 'target-1',
  });
  assert.equal(unknownTruthy.available, false);
  assert.equal(unknownTruthy.status, 'offline');
  assert.notEqual(unknownTruthy.status, 'online');
  assert.equal(unknownTruthy.verifiedCapabilities.length, 0);
  assert.equal(unknownTruthy.availableActions.length, 0);
  assert.equal(unknownTruthy.reason, 'invalid-boolean-input');
  assert.equal(channelCardProblem(unknownTruthy), null);
  for (const badValue of [1, null, {}, [], 0, 'true']) {
    const badCard = deriveRttChannel({ ...onlineInput, controlBlockFound: badValue });
    assert.equal(badCard.available, false, JSON.stringify(badValue));
    assert.notEqual(badCard.status, 'online');
    assert.equal(badCard.reason, 'invalid-boolean-input');
    assert.equal(channelCardProblem(badCard), null);
  }

  for (const [field, reason] of [
    ['targetReset', 'target-reset'],
    ['debugSessionConflict', 'debug-session-conflict'],
    ['controlBlockConflict', 'control-block-conflict'],
  ]) {
    const conflicted = deriveRttChannel({ ...onlineInput, [field]: true });
    assert.equal(conflicted.available, false, field);
    assert.notEqual(conflicted.status, 'online');
    assert.equal(conflicted.liveState, 'unverified');
    assert.equal(conflicted.verifiedCapabilities.length, 0);
    assert.equal(conflicted.availableActions.length, 0);
    assert.equal(conflicted.reason, reason);
    assert.equal(channelCardProblem(conflicted), null);
    const nonBooleanConflict = deriveRttChannel({ ...onlineInput, [field]: 'yes' });
    assert.equal(nonBooleanConflict.available, false);
    assert.equal(nonBooleanConflict.reason, 'invalid-boolean-input');
  }

  // null / 非对象：不抛 TypeError，统一安全不可用卡片。
  for (const badInput of [null, 42, 'rtt', [], true]) {
    let card;
    assert.doesNotThrow(() => { card = deriveRttChannel(badInput); });
    assert.equal(card.available, false);
    assert.equal(card.status, 'offline');
    assert.equal(card.liveState, 'offline');
    assert.equal(card.reason, 'invalid-input');
    assert.equal(card.verifiedCapabilities.length, 0);
    assert.equal(card.availableActions.length, 0);
    assert.equal(channelCardProblem(card), null);
  }

  // 矛盾卡片必须被 channelCardProblem 拒绝（结构化失败）。
  const contradictory = { ...deriveRttChannel(onlineInput), available: false };
  const contradictoryProblem = channelCardProblem(contradictory);
  assert.equal(contradictoryProblem.ok, false);
  assert.equal(contradictoryProblem.code, 'bench/invalid-card');
  const fakeOnline = {
    ...deriveRttChannel(onlineInput),
    verifiedCapabilities: [],
  };
  assert.equal(channelCardProblem(fakeOnline).ok, false);
  const fakeOfflineWithActions = {
    ...deriveRttChannel({ ...onlineInput, targetReset: true }),
    availableActions: ['rtt-read'],
  };
  assert.equal(channelCardProblem(fakeOfflineWithActions).ok, false);
});

test('P1 SSH 在线状态：configured/reachable/host-key/auth/occupied 与 controllable 条件', () => {
  // P1-4：无稳定身份/可信发现时不得 bound 或 controllable。
  const unconfigured = deriveSshStatus({});
  assert.equal(unconfigured.channel, 'ssh');
  assert.equal(unconfigured.bound, false);
  assert.equal(unconfigured.identityStatus, 'candidate-unverified');
  assert.equal(unconfigured.liveState, 'candidate');
  assert.equal(unconfigured.controllable, false);
  assert.equal(unconfigured.available, false);
  assert.equal(unconfigured.reason, 'ssh-discovery-untrusted');
  assert.equal(unconfigured.stableDeviceId, null);
  assert.equal(channelCardProblem(unconfigured), null);

  const untrustedDiscovery = deriveSshStatus({ configured: false, trustedDiscovery: false });
  assert.equal(untrustedDiscovery.identityStatus, 'candidate-unverified');
  assert.equal(untrustedDiscovery.liveState, 'candidate');
  assert.equal(untrustedDiscovery.bound, false);
  assert.equal(untrustedDiscovery.controllable, false);
  assert.equal(untrustedDiscovery.reason, 'ssh-discovery-untrusted');
  assert.equal(channelCardProblem(untrustedDiscovery), null);

  const trustedDiscoveryOnly = deriveSshStatus({ configured: false, trustedDiscovery: true });
  assert.equal(trustedDiscoveryOnly.identityStatus, 'candidate-unverified');
  assert.equal(trustedDiscoveryOnly.controllable, false);
  assert.equal(trustedDiscoveryOnly.reason, 'ssh-discovery-not-configured');

  // 缺少身份字段：configured/reachable/hostKey/auth 全真也不能可控或绑定。
  const noIdentity = deriveSshStatus({
    configured: true, trustedDiscovery: true, reachable: true, hostKeyVerified: true, authReady: true,
  });
  assert.equal(noIdentity.bound, false);
  assert.equal(noIdentity.controllable, false);
  assert.equal(noIdentity.available, false);
  assert.equal(noIdentity.identityStatus, 'candidate-unverified');
  assert.equal(noIdentity.liveState, 'unverified');
  assert.equal(noIdentity.status, 'unverified');
  assert.equal(noIdentity.reason, 'ssh-host-ref-required');
  assert.equal(channelCardProblem(noIdentity), null);
  const noCredential = deriveSshStatus({
    configured: true, trustedDiscovery: true, reachable: true, hostKeyVerified: true, authReady: true,
    hostRef: SSH_IDENTITY.hostRef, hostKeyFingerprint: SSH_IDENTITY.hostKeyFingerprint,
  });
  assert.equal(noCredential.controllable, false);
  assert.equal(noCredential.bound, false);
  assert.equal(noCredential.reason, 'ssh-credential-ref-required');
  const badCredential = deriveSshStatus(sshStatusInput({ credentialRef: 'hunter2' }));
  assert.equal(badCredential.controllable, false);
  assert.equal(badCredential.bound, false);
  assert.equal(badCredential.reason, 'ssh-credential-ref-invalid');

  // 非严格布尔真值：绝不真值通过。
  const truthyInputs = deriveSshStatus({
    configured: true, trustedDiscovery: true, reachable: 1, hostKeyVerified: 'yes', authReady: {}, ...SSH_IDENTITY,
  });
  assert.equal(truthyInputs.controllable, false);
  assert.equal(truthyInputs.bound, false);
  assert.equal(truthyInputs.reason, 'invalid-boolean-input');
  assert.equal(channelCardProblem(truthyInputs), null);

  // trustedDiscovery=false 即使 configured=true 也不可越权。
  const untrustedConfigured = deriveSshStatus(sshStatusInput({ trustedDiscovery: false }));
  assert.equal(untrustedConfigured.controllable, false);
  assert.equal(untrustedConfigured.bound, false);
  assert.equal(untrustedConfigured.reason, 'ssh-discovery-untrusted');
  assert.equal(channelCardProblem(untrustedConfigured), null);

  const unreachable = deriveSshStatus(sshStatusInput({ reachable: false, hostKeyVerified: false, authReady: false }));
  assert.equal(unreachable.identityStatus, 'bound');
  assert.equal(unreachable.bound, true);
  assert.equal(unreachable.liveState, 'offline');
  assert.equal(unreachable.status, 'offline');
  assert.equal(unreachable.controllable, false);
  assert.equal(unreachable.reason, 'ssh-unreachable');
  assert.equal(channelCardProblem(unreachable), null);

  // 不可达优先于残留占用标记：不得返回 liveState:'occupied'。
  const occupiedDisconnected = deriveSshStatus(sshStatusInput({
    reachable: false, sessionOccupied: true, occupiedReason: 'debug-session-active',
  }));
  assert.equal(occupiedDisconnected.liveState, 'offline');
  assert.equal(occupiedDisconnected.status, 'offline');
  assert.equal(occupiedDisconnected.controllable, false);
  assert.equal(occupiedDisconnected.occupied, true);
  assert.equal(occupiedDisconnected.reason, 'ssh-unreachable-session-occupied');
  assert.equal(occupiedDisconnected.occupiedReason, 'debug-session-active');
  assert.ok(occupiedDisconnected.preconditions.includes('session-release'));
  assert.ok(occupiedDisconnected.preconditions.includes('reachable'));
  assert.equal(channelCardProblem(occupiedDisconnected), null);

  const reachable = deriveSshStatus(sshStatusInput({ hostKeyVerified: false }));
  assert.equal(reachable.liveState, 'reachable');
  assert.equal(reachable.status, 'unverified');
  assert.equal(reachable.controllable, false);
  assert.equal(reachable.reason, 'ssh-host-key-unverified');
  assert.equal(channelCardProblem(reachable), null);

  const hostKey = deriveSshStatus(sshStatusInput({ authReady: false }));
  assert.equal(hostKey.liveState, 'host-key-verified');
  assert.equal(hostKey.controllable, false);
  assert.equal(hostKey.reason, 'ssh-auth-not-ready');

  const online = deriveSshStatus(sshStatusInput());
  assert.equal(online.liveState, 'verified-online');
  assert.equal(online.status, 'online');
  assert.equal(online.bound, true);
  assert.equal(online.controllable, true);
  assert.equal(online.available, true);
  assert.equal(online.reason, 'ssh-controllable');
  assert.ok(online.verifiedCapabilities.includes('ssh'));
  assert.ok(online.verifiedCapabilities.includes('control'));
  assert.equal(online.unverifiedCapabilities.length, 0);
  assert.ok(online.availableActions.length > 0);
  assert.equal(online.hostRef, 'bench-host-1');
  assert.equal(online.hostKeyFingerprint, `sha256-${'A'.repeat(43)}`);
  assert.equal(online.stableDeviceId, sshId().stableDeviceId);
  assert.equal(online.identity.complete, true);
  assert.equal(channelCardProblem(online), null);

  // stableDeviceId 必须与 hostRef+指纹 派生一致。
  const wrongStable = deriveSshStatus(sshStatusInput({ stableDeviceId: sshId({ hostRef: 'bench-host-2' }).stableDeviceId }));
  assert.equal(wrongStable.controllable, false);
  assert.equal(wrongStable.bound, false);
  assert.equal(wrongStable.reason, 'ssh-stable-id-mismatch');
  const matchingStable = deriveSshStatus(sshStatusInput({ stableDeviceId: sshId().stableDeviceId }));
  assert.equal(matchingStable.controllable, true);

  const occupied = deriveSshStatus(sshStatusInput({
    sessionOccupied: true, occupiedReason: 'debug-session-active',
  }));
  assert.equal(occupied.liveState, 'occupied');
  assert.equal(occupied.status, 'unverified');
  assert.equal(occupied.controllable, false);
  assert.equal(occupied.available, false);
  assert.equal(occupied.occupied, true);
  assert.equal(occupied.occupiedReason, 'debug-session-active');
  assert.equal(occupied.reason, 'ssh-session-occupied');
  assert.equal(occupied.verifiedCapabilities.length, 0);
  assert.equal(occupied.availableActions.length, 0);
  assert.equal(channelCardProblem(occupied), null);
  const occupiedDefault = deriveSshStatus(sshStatusInput({ sessionOccupied: true }));
  assert.equal(occupiedDefault.occupiedReason, 'session-occupied');

  // null / 非对象：不抛 TypeError，安全离线卡片。
  for (const badInput of [null, 42, 'ssh', []]) {
    let card;
    assert.doesNotThrow(() => { card = deriveSshStatus(badInput); });
    assert.equal(card.bound, false);
    assert.equal(card.controllable, false);
    assert.equal(card.status, 'offline');
    assert.equal(card.liveState, 'offline');
    assert.equal(card.reason, 'invalid-input');
    assert.equal(channelCardProblem(card), null);
  }

  // 真值表：controllable 仅由 身份完整 && trustedDiscovery && configured && reachable &&
  // hostKeyVerified && authReady && !occupied 决定。
  for (const configured of [false, true]) {
    for (const reach of [false, true]) {
      for (const hostKeyOk of [false, true]) {
        for (const authOk of [false, true]) {
          for (const occupiedFlag of [false, true]) {
            const status = deriveSshStatus(sshStatusInput({
              configured,
              reachable: reach,
              hostKeyVerified: hostKeyOk,
              authReady: authOk,
              sessionOccupied: occupiedFlag,
            }));
            const expected = configured && reach && hostKeyOk && authOk && !occupiedFlag;
            assert.equal(status.controllable, expected, JSON.stringify({ configured, reach, hostKeyOk, authOk, occupiedFlag }));
            assert.equal(status.available, expected);
            assert.equal(channelCardProblem(status), null);
            assert.ok(IDENTITY_STATUSES.includes(status.identityStatus));
            assert.ok(CHANNEL_LIVE_STATES.includes(status.liveState));
          }
        }
      }
    }
  }
});

test('P1 通道卡片/发现清单模型：字段、状态枚举与静态目录/动态清单分离', () => {
  assert.deepEqual(IDENTITY_STATUSES, ['unbound', 'candidate-unverified', 'bound']);
  for (const liveState of [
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
  ]) {
    assert.ok(CHANNEL_LIVE_STATES.includes(liveState), `liveState 缺少 ${liveState}`);
  }
  assert.deepEqual(CHANNEL_CARD_FIELDS, [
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
  assert.deepEqual(DISCOVERY_STATUSES, {
    HOST_INTERFACE_SEEN: 'host-interface-seen',
    CANDIDATE: 'candidate',
    IDENTITY_VERIFIED: 'identity-verified',
    BOUND_ONLINE: 'bound-online',
    BOUND_OFFLINE: 'bound-offline',
    OCCUPIED: 'occupied',
    AMBIGUOUS: 'ambiguous',
    UNVERIFIED: 'unverified',
  });
  assert.deepEqual(DISCOVERY_STATUS_VALUES, [
    'host-interface-seen',
    'candidate',
    'identity-verified',
    'bound-online',
    'bound-offline',
    'occupied',
    'ambiguous',
    'unverified',
  ]);
  for (const status of ['host-interface-seen', 'candidate', 'unverified', 'ambiguous']) {
    assert.equal(DISCOVERY_STATUS_TRUST[status], 'untrusted');
  }
  assert.equal(DISCOVERY_STATUS_TRUST['identity-verified'], 'verified');
  for (const status of ['bound-online', 'bound-offline', 'occupied']) {
    assert.equal(DISCOVERY_STATUS_TRUST[status], 'bound');
  }
  for (const status of DISCOVERY_STATUS_VALUES) {
    assert.ok(DISCOVERY_STATUS_TRUST[status] !== undefined);
  }

  // 工具静态目录与动态设备清单分离：静态目录不动态枚举，动态清单带状态枚举。
  assert.equal(INVENTORY_MODEL.staticToolCatalog.kind, 'static-tool-catalog');
  assert.equal(INVENTORY_MODEL.staticToolCatalog.mutable, false);
  assert.equal(INVENTORY_MODEL.staticToolCatalog.enumeratesDevices, false);
  assert.deepEqual(INVENTORY_MODEL.staticToolCatalog.itemStatuses, []);
  assert.equal(INVENTORY_MODEL.dynamicDeviceManifest.kind, 'dynamic-device-manifest');
  assert.equal(INVENTORY_MODEL.dynamicDeviceManifest.mutable, true);
  assert.equal(INVENTORY_MODEL.dynamicDeviceManifest.enumeratesDevices, true);
  assert.deepEqual(INVENTORY_MODEL.dynamicDeviceManifest.itemStatuses, DISCOVERY_STATUS_VALUES);
  assert.deepEqual(INVENTORY_MODEL.separationFields, ['kind', 'mutable', 'enumeratesDevices', 'itemStatuses']);

  // 卡片校验：通过返回 null；失败返回结构化 bench/invalid-card（P2-3）。
  const card = deriveRttChannel({ probeProtocolSupportsRtt: true });
  assert.equal(channelCardProblem(card), null);
  const expectations = [
    [{ ...card, channel: 'mystery' }, /unknown channel/],
    [{ ...card, bound: 'no' }, /bound/],
    [{ ...card, identityStatus: 'weird' }, /identityStatus/],
    [{ ...card, liveState: 'weird' }, /liveState/],
    [{ ...card, verifiedCapabilities: [1] }, /string array/],
  ];
  for (const [badCard, pattern] of expectations) {
    const problem = channelCardProblem(badCard);
    assert.equal(problem.ok, false, JSON.stringify(badCard));
    assert.equal(problem.code, 'bench/invalid-card');
    assert.match(problem.message, pattern);
    assert.equal(Object.isFrozen(problem), true);
  }
  const missingField = { ...card };
  delete missingField.reason;
  const missingProblem = channelCardProblem(missingField);
  assert.equal(missingProblem.ok, false);
  assert.equal(missingProblem.code, 'bench/invalid-card');
  assert.match(missingProblem.message, /missing reason/);

  // 非普通对象/null/数组/字符串 → 结构化失败而不是抛错。
  for (const badCard of [null, undefined, [], 'ssh', 42]) {
    let problem;
    assert.doesNotThrow(() => { problem = channelCardProblem(badCard); });
    assert.equal(problem.ok, false);
    assert.equal(problem.code, 'bench/invalid-card');
    assert.equal(typeof problem.reason, 'string');
  }
  // 可选布尔字段类型检查。
  for (const field of ['bindable', 'derived', 'available', 'configured', 'controllable', 'occupied']) {
    const problem = channelCardProblem({ ...card, [field]: 'yes' });
    assert.equal(problem.ok, false, field);
    assert.equal(problem.code, 'bench/invalid-card');
  }
  // 一致性校验：available 与 status/liveState/能力/动作/前置条件矛盾必须报错。
  const online = deriveRttChannel({
    probeProtocolSupportsRtt: true, debugSessionActive: true, targetVerified: true, controlBlockFound: true,
    debugSessionRef: 'debug-session-1', targetRef: 'target-1',
  });
  assert.equal(channelCardProblem(online), null);
  assert.equal(channelCardProblem({ ...online, status: 'offline' }).ok, false);
  assert.equal(channelCardProblem({ ...online, liveState: 'offline' }).ok, false);
  assert.equal(channelCardProblem({ ...online, preconditions: ['target-verified'] }).ok, false);
  assert.equal(channelCardProblem({ ...online, verifiedCapabilities: [] }).ok, false);
  assert.equal(channelCardProblem({ ...online, dependsOn: { debugSessionRef: null, targetRef: 'target-1' } }).ok, false);
  const offlineCard = deriveRttChannel({ probeProtocolSupportsRtt: true });
  assert.equal(channelCardProblem({ ...offlineCard, status: 'online' }).ok, false);
  assert.equal(channelCardProblem({ ...offlineCard, liveState: 'verified-online' }).ok, false);
  assert.equal(channelCardProblem({ ...offlineCard, verifiedCapabilities: ['rtt'] }).ok, false);
  assert.equal(channelCardProblem({ ...offlineCard, availableActions: ['rtt-read'] }).ok, false);
  assert.equal(channelCardProblem({ ...offlineCard, dependsOn: 'bad' }).ok, false);
  assert.equal(channelCardProblem({ ...offlineCard, status: 'bogus' }).ok, false);
});

test('P1 歧义与占用判定：bench/device-ambiguous、bench/device-in-use', () => {
  assert.deepEqual(candidateAmbiguityVerdict(['dev-a']), { ok: true, ambiguous: false, candidate: 'dev-a' });
  assert.deepEqual(candidateAmbiguityVerdict([]), { ok: true, ambiguous: false, candidate: null });
  // 纯字符串候选没有实例上下文：即使字符串相同，长度 >= 2 也按克隆歧义 fail-closed。
  const duplicatedStrings = candidateAmbiguityVerdict(['dev-a', 'dev-a']);
  assert.equal(duplicatedStrings.ok, false);
  assert.equal(duplicatedStrings.code, 'bench/device-ambiguous');
  assert.equal(duplicatedStrings.reason, 'device-ambiguous');
  const ambiguous = candidateAmbiguityVerdict(['dev-a', 'dev-b']);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'bench/device-ambiguous');
  assert.equal(ambiguous.reason, 'device-ambiguous');
  assert.equal(Object.isFrozen(ambiguous), true);
  const nonArray = candidateAmbiguityVerdict('nope');
  assert.equal(nonArray.code, 'bench/invalid-binding');
  assert.equal(Object.isFrozen(nonArray), true);
  assert.equal(typeof nonArray.message, 'string');
  assert.ok(nonArray.details !== undefined);

  // P2-4 坏候选整次失败关闭：绝不 filter 后宣称唯一。
  const corrupt = candidateAmbiguityVerdict(['valid-a', 7, {}, '', null]);
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.code, 'bench/invalid-binding');
  assert.equal(corrupt.reason, 'candidate-invalid');
  assert.equal(Object.isFrozen(corrupt), true);
  for (const badCandidate of [null, undefined, 7, '', ' padded ', 'bad\u0001id', { candidateId: '' }, { candidateId: 'a', containerId: 'bad' }]) {
    const result = candidateAmbiguityVerdict([badCandidate]);
    assert.equal(result.ok, false, JSON.stringify(badCandidate));
    assert.equal(result.code, 'bench/invalid-binding');
  }

  // P1-2 对象候选/实例上下文：同一实例可去重；不同实例或未证明同实例不得合并为唯一。
  const sameInstance = candidateAmbiguityVerdict([
    { candidateId: 'clone-id', instanceToken: 'instance-1' },
    { candidateId: 'clone-id', instanceToken: 'instance-1' },
  ]);
  assert.equal(sameInstance.ok, true);
  assert.equal(sameInstance.ambiguous, false);
  assert.equal(sameInstance.candidate.candidateId, 'clone-id');
  assert.equal(sameInstance.candidate.instanceContext, 'instance:INSTANCE-1');
  const twoInstances = candidateAmbiguityVerdict([
    { candidateId: 'clone-id', instanceToken: 'instance-1' },
    { candidateId: 'clone-id', instanceToken: 'instance-2' },
  ]);
  assert.equal(twoInstances.ok, false);
  assert.equal(twoInstances.code, 'bench/device-ambiguous');
  const noInstanceProof = candidateAmbiguityVerdict([
    { candidateId: 'clone-id' },
    { candidateId: 'clone-id' },
  ]);
  assert.equal(noInstanceProof.ok, false);
  assert.equal(noInstanceProof.code, 'bench/device-ambiguous');
  const twoStringsSameId = candidateAmbiguityVerdict(['clone-id', 'clone-id']);
  assert.equal(twoStringsSameId.ok, false);
  assert.equal(twoStringsSameId.code, 'bench/device-ambiguous');
  const mixedStringObject = candidateAmbiguityVerdict(['clone-id', { candidateId: 'clone-id', instanceToken: 'instance-1' }]);
  assert.equal(mixedStringObject.ok, false);
  assert.equal(mixedStringObject.code, 'bench/device-ambiguous');

  assert.equal(deviceUseVerdict({}).ok, true);
  assert.equal(deviceUseVerdict({ occupant: 'session-1', requester: 'session-1' }).ok, true);
  const inUse = deviceUseVerdict({ occupant: 'session-1', requester: 'session-2' });
  assert.equal(inUse.ok, false);
  assert.equal(inUse.code, 'bench/device-in-use');
  assert.equal(inUse.reason, 'device-in-use');
  for (const badInput of [null, 42, 'session', []]) {
    let result;
    assert.doesNotThrow(() => { result = deviceUseVerdict(badInput); });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'bench/invalid-binding');
    assert.equal(Object.isFrozen(result), true);
  }
});

/* ─────────────────────────── 专家反例固定回归 ─────────────────────────── */

test('回归 P1-1/P1-3/P1-4：Host 证据、目标确认、RTT 与 SSH 反例全部 fail-closed', () => {
  // target_missing_confirmation / target_string_false_confirmation / target_conflicting_evidence
  assert.equal(resolveTargetId({ targetId: `esp32s3:${MAC}` }).code, 'bench/target-unverified');
  assert.equal(resolveTargetId({ targetId: `esp32s3:${MAC}`, verified: 'false' }).code, 'bench/target-unverified');
  const conflicting = resolveTargetId({ targetId: `esp32s3:${MAC}`, mac: MAC_OTHER, verified: true });
  assert.equal(conflicting.code, 'bench/identity-mismatch');
  // benchid_from_missing_confirmation
  assert.equal(deriveBenchId({
    projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'],
  }).code, 'bench/target-unverified');
  // stable_source_is_caller_asserted / stable_result_mutable
  const asserted = createStableDeviceId({
    role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'CALLER-ASSERTED-SERIAL',
  });
  assert.equal(asserted.ok, false);
  assert.equal(asserted.reason, 'identity-source-not-host-evidence');
  const mutableResult = serialId();
  const beforeMutation = mutableResult.stableDeviceId;
  let mutated = false;
  try {
    mutableResult.stableDeviceId = 'bench-v1:serial:usb-mac:AA:BB:CC:DD:EE:FF';
  } catch {
    mutated = true;
  }
  assert.equal(mutated || mutableResult.stableDeviceId === beforeMutation, true);
  assert.equal(mutableResult.stableDeviceId, beforeMutation);
  assert.equal(Object.isFrozen(mutableResult), true);

  // rtt_missing_dependency_refs / rtt_unknown_truthy_inputs / rtt_conflict_fields_ignored
  const rttBase = {
    probeProtocolSupportsRtt: true,
    debugSessionActive: true,
    targetVerified: true,
    controlBlockFound: true,
  };
  assert.equal(deriveRttChannel(rttBase).available, false);
  const rttUnknown = deriveRttChannel({ ...rttBase, probeProtocolSupportsRtt: 'yes', debugSessionRef: 'd', targetRef: 't' });
  assert.equal(rttUnknown.available, false);
  assert.equal(rttUnknown.status, 'offline');
  assert.equal(rttUnknown.verifiedCapabilities.length, 0);
  const rttConflict = deriveRttChannel({
    ...rttBase, debugSessionRef: 'd', targetRef: 't',
    targetReset: true, controlBlockConflict: true, debugSessionConflict: true,
  });
  assert.equal(rttConflict.available, false);
  assert.notEqual(rttConflict.status, 'online');
  assert.equal(rttConflict.verifiedCapabilities.length, 0);
  assert.equal(channelCardProblem(rttConflict), null);
  // rtt_contradictory_card_passes_validator / rtt_null_exception / rtt_primitive_non_object
  const contradictory = { ...rttUnknown, status: 'online', liveState: 'verified-online' };
  assert.equal(channelCardProblem(contradictory).ok, false);
  assert.equal(channelCardProblem(contradictory).code, 'bench/invalid-card');
  assert.doesNotThrow(() => deriveRttChannel(null));
  const primitiveRtt = deriveRttChannel(42);
  assert.equal(primitiveRtt.available, false);
  assert.equal(primitiveRtt.status, 'offline');
  assert.equal(primitiveRtt.reason, 'invalid-input');

  // ssh_control_without_identity_fields / ssh_unknown_truthy_inputs
  const noIdentitySsh = deriveSshStatus({ configured: true, reachable: true, hostKeyVerified: true, authReady: true });
  assert.equal(noIdentitySsh.controllable, false);
  assert.equal(noIdentitySsh.bound, false);
  const unknownTruthySsh = deriveSshStatus({
    configured: true, reachable: 1, hostKeyVerified: 'yes', authReady: {}, ...SSH_IDENTITY,
  });
  assert.equal(unknownTruthySsh.controllable, false);
  // ssh_trusted_discovery_false_but_configured
  const untrustedConfigured = deriveSshStatus({
    configured: true, trustedDiscovery: false, reachable: true, hostKeyVerified: true, authReady: true, ...SSH_IDENTITY,
  });
  assert.equal(untrustedConfigured.controllable, false);
  // ssh_occupied_beats_disconnected
  const occupiedDisconnected = deriveSshStatus(sshStatusInput({ reachable: false, sessionOccupied: true }));
  assert.equal(occupiedDisconnected.liveState, 'offline');
  assert.notEqual(occupiedDisconnected.liveState, 'occupied');
  assert.equal(occupiedDisconnected.reason, 'ssh-unreachable-session-occupied');
  // ssh_null_exception
  assert.doesNotThrow(() => deriveSshStatus(null));
  assert.equal(deriveSshStatus(null).reason, 'invalid-input');
});

test('回归 P1-2：克隆 serial、候选实例、冲突标识、位置父路径、远端指纹与预计算键', () => {
  // clone_same_vidpid_evidence_verdict：同 serial 同 VID/PID 但无实例上下文 → 不确认同一设备。
  const cloneSameA = serialId({ serial: 'CLONE-SAME-VIDPID', vendorId: '1111', productId: '2222' });
  const cloneSameB = serialId({ serial: 'CLONE-SAME-VIDPID', vendorId: '1111', productId: '2222' });
  assert.equal(cloneSameA.stableDeviceId, cloneSameB.stableDeviceId);
  const sameVidNoInstance = identityEvidenceVerdict(cloneSameA, cloneSameB);
  assert.equal(sameVidNoInstance.ok, false);
  assert.equal(sameVidNoInstance.reason, 'instance-context-unverified');
  assert.equal(sameVidNoInstance.details.contextVerified, false);
  // Host 证据对象可直接作为 identityEvidenceVerdict 输入（role 决定稳定 ID）。
  const directEvidenceA = serialEvidence({
    serial: 'CLONE-SAME-VIDPID', vendorId: '1111', productId: '2222', instanceToken: 'direct-inst',
  });
  const directEvidenceB = serialEvidence({
    serial: 'CLONE-SAME-VIDPID', vendorId: '1111', productId: '2222', instanceToken: 'direct-inst',
  });
  const directVerdict = identityEvidenceVerdict(directEvidenceA, directEvidenceB);
  assert.equal(directVerdict.ok, true, JSON.stringify(directVerdict));
  assert.equal(directVerdict.vidPidMatched, true);
  assert.equal(directVerdict.instanceMatched, true);
  const cloneSameDifferentInstance = identityEvidenceVerdict(
    serialId({ serial: 'CLONE-SAME-VIDPID', vendorId: '1111', productId: '2222', instanceToken: 'inst-a' }),
    serialId({ serial: 'CLONE-SAME-VIDPID', vendorId: '1111', productId: '2222', instanceToken: 'inst-b' }),
  );
  assert.equal(cloneSameDifferentInstance.ok, false);
  assert.equal(cloneSameDifferentInstance.reason, 'instance-mismatch');

  // clone_equivalence_ignores_vidpid
  const eqCloneA = equivalenceKeys([{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL', vendorId: '1111', productId: '2222' }) }]);
  const eqCloneB = equivalenceKeys([{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL', vendorId: '3333', productId: '4444' }) }]);
  assert.equal(eqCloneA.ok, true);
  assert.equal(eqCloneB.ok, true);
  assert.notEqual(eqCloneA.ownershipKey, eqCloneB.ownershipKey);
  const cloneVerdict = ownershipConflictVerdict({
    existing: [{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL', vendorId: '1111', productId: '2222' }) }],
    candidate: [{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL', vendorId: '3333', productId: '4444' }) }],
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(cloneVerdict.ok, true);
  assert.equal(cloneVerdict.overlap, false);

  // clone_candidate_ids_collapse_before_ambiguity_check
  const cloneIds = [
    serialId({ serial: 'CLONE-SERIAL', vendorId: '1111', productId: '2222' }).stableDeviceId,
    serialId({ serial: 'CLONE-SERIAL', vendorId: '3333', productId: '4444' }).stableDeviceId,
  ];
  assert.equal(new Set(cloneIds).size, 1);
  const mergedById = candidateAmbiguityVerdict([
    { candidateId: cloneIds[0], instanceToken: 'serial-a' },
    { candidateId: cloneIds[1], instanceToken: 'serial-b' },
  ]);
  assert.equal(mergedById.ok, false);
  assert.equal(mergedById.code, 'bench/device-ambiguous');
  const unprovenById = candidateAmbiguityVerdict(cloneIds);
  assert.equal(unprovenById.ok, false, '纯字符串候选不得按同值去重折叠为唯一候选');
  assert.equal(unprovenById.code, 'bench/device-ambiguous');

  // conflicting_identifiers_bridge_aliases
  const conflictingClue = {
    stableDeviceId: 'bench-v1:serial:usb-serial:DISPLAYED-ALPHA',
    hostEvidence: serialEvidence({ serial: 'DISPLAYED-ALPHA' }),
    serial: 'DISPLAYED-BETA',
  };
  const conflicting = equivalenceKeys([conflictingClue]);
  assert.equal(conflicting.ok, false);
  assert.equal(conflicting.code, 'bench/identity-mismatch');

  // positional_parent_false_merge
  const behindHubA = [{ hostEvidence: serialEvidence({ serial: 'BOARD-A' }), pnpParent: ROOT_HUB_PARENT }];
  const behindHubB = [{ hostEvidence: serialEvidence({ serial: 'BOARD-B' }), pnpParent: ROOT_HUB_PARENT }];
  const hubVerdict = ownershipConflictVerdict({
    existing: behindHubA, candidate: behindHubB,
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(hubVerdict.ok, true);
  assert.equal(hubVerdict.overlap, false);

  // precomputed_equivalence_not_validated
  const forged = { ok: true, scope: 'local', keys: [] };
  const forgedVerdict = ownershipConflictVerdict({
    existing: forged, candidate: forged,
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(forgedVerdict.ok, false);
  assert.equal(forgedVerdict.code, 'bench/unstable-device-id');

  // remote_scope_ignores_host_key
  const remoteA = { hostEvidence: serialEvidence(), executionHostRef: 'lab-host', hostKeyFingerprint: FINGERPRINT };
  const remoteB = { hostEvidence: serialEvidence(), executionHostRef: 'lab-host', hostKeyFingerprint: FINGERPRINT_OTHER };
  const remoteEqA = equivalenceKeys([remoteA]);
  const remoteEqB = equivalenceKeys([remoteB]);
  assert.equal(remoteEqA.ok, true);
  assert.equal(remoteEqB.ok, true);
  assert.notEqual(remoteEqA.ownershipKey, remoteEqB.ownershipKey);
  assert.notEqual(remoteEqA.scope, remoteEqB.scope);

  // ssh_fingerprint_noncanonical_bits
  const validFp = 'A'.repeat(43);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lastIndex = alphabet.indexOf(validFp.at(-1));
  const alternateFp = validFp.slice(0, -1) + alphabet[lastIndex + 1];
  assert.equal(validFp.length, 43);
  assert.equal(normalizeSshFingerprintToken(`SHA256:${validFp}`), `sha256-${validFp}`);
  assert.equal(normalizeSshFingerprintToken(`SHA256:${alternateFp}`), null, '非规范低位编码必须拒绝');
  assert.notEqual(normalizeSshFingerprintToken(`SHA256:${validFp}`), normalizeSshFingerprintToken(`SHA256:${alternateFp}`));
  // 等价 base64url 输入归一化为同一 token。
  const urlish = validFp.replace(/A/gu, 'A');
  assert.equal(normalizeSshFingerprintToken(`sha256:${urlish}`), `sha256-${validFp}`);
});

test('回归 P1-5/P1-6：碰撞完整输入指纹、salt 重试、严格 revision 与空值保护', () => {
  const deriveBase = {
    projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial', 'probe'], verified: true,
  };
  const base = deriveBenchId(deriveBase);
  assert.equal(base.benchId, 'bench-2c4c7eb31597e1b00c522f616fc74e9e');
  // collision_same_project_target_different_roles：完整 profileRef + role-set 不同必须冲突。
  const existing = {
    benchId: base.benchId,
    projectKey: PROJECT_A,
    targetId: `esp32s3:${MAC}`,
    profileRef: 'esp32s3',
    bindings: [{ role: 'serial' }, { role: 'probe' }],
  };
  const sameProjectTargetDifferentRoles = {
    benchId: base.benchId,
    projectKey: PROJECT_A,
    targetId: `esp32s3:${MAC}`,
    profileRef: 'stm32u5a5',
    bindings: [{ role: 'logic' }],
  };
  const roleCollision = checkBenchIdCollision([existing], sameProjectTargetDifferentRoles);
  assert.equal(roleCollision.ok, false);
  assert.equal(roleCollision.code, 'bench/id-collision');
  const rolesOnlyDifferent = {
    benchId: base.benchId,
    projectKey: PROJECT_A,
    targetId: `esp32s3:${MAC}`,
    profileRef: 'esp32s3',
    bindings: [{ role: 'logic' }],
  };
  assert.equal(checkBenchIdCollision([existing], rolesOnlyDifferent).code, 'bench/id-collision');
  // collision_accepts_unvalidated_new_id
  const invalidNewId = checkBenchIdCollision([], {
    benchId: 'not-a-bench-id', projectKey: PROJECT_A, targetId: `esp32s3:${MAC}`,
  });
  assert.equal(invalidNewId.ok, false);
  assert.equal(invalidNewId.code, 'bench/invalid-bench');
  // benchid_derivation_independent / benchid_sha_boundaries / benchid_roles_and_order
  const independentCanonical = JSON.stringify(['skylight-bench-v1', 1, PROJECT_A, `esp32s3:${MAC}`, ['probe', 'serial']]);
  const independentDigest = sha256Hex('skylight-bench-v1\n' + independentCanonical);
  assert.equal(base.benchId, 'bench-' + independentDigest.slice(0, 32));
  assert.equal(sha256Hex({ toString: () => 'abc' }), sha256Hex('abc'));
  for (const vector of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(65), '明窗\u0000z']) {
    assert.match(sha256Hex(vector), /^[0-9a-f]{64}$/u);
  }
  assert.equal(deriveBenchId({ ...deriveBase, roles: ['probe', 'serial', 'serial'] }).benchId, base.benchId);
  assert.notEqual(deriveBenchId({ ...deriveBase, roles: ['serial'] }).benchId, base.benchId);

  // revision_optional_bypass / revision_unsafe_integer / revision_negative_zero
  assert.equal(compareExpectedRevision(undefined, 'not-an-integer').ok, false);
  assert.equal(compareExpectedRevision(null, -999).ok, false);
  assert.equal(compareExpectedRevision(undefined, 3).code, 'bench/revision-conflict');
  assert.equal(compareExpectedRevision(null, 3).code, 'bench/revision-conflict');
  assert.equal(compareExpectedRevision(9007199254740993, 9007199254740992).ok, false);
  assert.equal(compareExpectedRevision(9007199254740992, 9007199254740992).ok, false);
  assert.equal(compareExpectedRevision(-0, 0).ok, false);
  assert.equal(compareExpectedRevision(0, -0).ok, false);
  assert.equal(compareOptionalRevision(undefined, 'not-an-integer').ok, false);
  assert.equal(compareOptionalRevision(null, -999).ok, false);
  assert.equal(compareOptionalRevision(undefined, 3).enforced, false);
  assert.equal(nextRevision(Number.MAX_SAFE_INTEGER).ok, false);
  // 安全 CAS 路径：写事务必须 enforced。
  assert.equal(compareExpectedRevision(0, 0).enforced, true);
  assert.equal(compareOptionalRevision(0, 0).enforced, true);
  assert.equal(nextRevision(4).revision, 5);
});

test('回归 P2/P3：继承属性、凭据引用、候选损坏、JSON 安全、控制字符与封闭码', () => {
  // inherited_only_binding：继承属性不参与校验。
  const inherited = Object.create(sshBinding());
  const inheritedResult = validateBinding(inherited, sshEvidence());
  assert.equal(inheritedResult.ok, false);
  assert.equal(inheritedResult.code, 'bench/invalid-binding');
  assert.equal(JSON.stringify(inherited), '{}');

  // validated_record_alias_mutable / validated_record_array_alias
  const bindingInput = serialBinding();
  const bindingOutput = validateBinding(bindingInput, serialEvidence());
  assert.equal(bindingOutput.binding === bindingInput, false);
  assert.equal(Object.isFrozen(bindingOutput.binding), true);
  const bindingArrayInput = [serialBinding()];
  const bindingArrayOutput = validateBindings(bindingArrayInput, serialEvidence());
  assert.equal(bindingArrayOutput.bindings === bindingArrayInput, false);
  assert.equal(Object.isFrozen(bindingArrayOutput.bindings), true);
  assert.equal(Object.isFrozen(bindingArrayOutput.bindings[0]), true);
  const recordOutput = validateBenchRecord(benchRecord(), [serialEvidence(), macEvidence('probe')]);
  assert.equal(Object.isFrozen(recordOutput.bench), true);
  assert.equal(Object.isFrozen(recordOutput.bench.bindings), true);

  // unknown_credential_like_password_accepted / ssh_binding_without_credential_ref / password_field_rejected
  assert.equal(validateBinding(sshBinding({ credentialRef: 'hunter2' }), sshEvidence()).code, 'bench/invalid-credential-ref');
  const withoutCredential = sshBinding();
  delete withoutCredential.credentialRef;
  assert.equal(validateBinding(withoutCredential, sshEvidence()).code, 'bench/invalid-credential-ref');
  assert.equal(credentialRefProblem('hunter2'), 'credential-ref-invalid');
  assert.equal(credentialRefProblem(VALID_CREDENTIAL_REF), null);
  assert.equal(validateBinding(sshBinding({ password: 'x' }), sshEvidence()).code, 'bench/secret-field-forbidden');

  // candidate_ambiguity_drops_invalid_candidates
  const dropped = candidateAmbiguityVerdict(['valid-a', 7, {}, '', null]);
  assert.equal(dropped.ok, false);
  assert.equal(dropped.code, 'bench/invalid-binding');

  // arbitrary_failure_code：构造器封闭枚举外码。
  const arbitrary = benchFailure('bench/not-in-enum', 'x', { kept: 1 }, 'peer-supplied');
  assert.equal(arbitrary.ok, false);
  assert.equal(arbitrary.code, 'bench/invalid-binding');
  assert.equal(arbitrary.details.originalCode, 'bench/not-in-enum');
  assert.equal(arbitrary.reason, 'peer-supplied');
  assert.equal(Object.isFrozen(arbitrary), true);

  // json_unsafe_bigint_failure / json_unsafe_circular_failure：任何输入下 JSON.stringify 不抛错。
  const bigintFailure = normalizeTargetId(1n);
  assert.equal(bigintFailure.ok, false);
  assert.doesNotThrow(() => JSON.stringify(bigintFailure));
  const circular = {};
  circular.self = circular;
  const circularFailure = normalizeTargetId(circular);
  assert.equal(circularFailure.ok, false);
  assert.doesNotThrow(() => JSON.stringify(circularFailure));
  const giant = { big: 10n, fn: () => {}, sym: Symbol('s'), undef: undefined, nan: Number.NaN, inf: Infinity };
  for (let index = 0; index < 100; index += 1) giant[`key${index}`] = index;
  giant.deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } };
  const nastyFailure = benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'nasty', giant, 'nasty-details');
  assert.doesNotThrow(() => JSON.stringify(nastyFailure));
  const serializedNasty = JSON.parse(JSON.stringify(nastyFailure));
  assert.equal(serializedNasty.details.big, '10');
  assert.equal(serializedNasty.details.fn, undefined);
  assert.equal(serializedNasty.details.sym, undefined);
  assert.equal(serializedNasty.details.undef, undefined);
  assert.equal(serializedNasty.details.nan, 'NaN');
  assert.ok(Object.keys(serializedNasty.details).length <= 66);

  // alias_c1_control_and_bidi
  assert.equal(benchAliasProblem('A\u0085B'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u202eB'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u202aB'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u2066B'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u007fB'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u0000B'), 'alias-invalid');
  assert.equal(benchAliasProblem('A\u009fB'), 'alias-invalid');
  assert.equal(benchAliasProblem('ok-alias'), null);

  // channel_card_unknown_input_shape / device_use_null_exception
  for (const badCard of [null, [], 'ssh']) {
    const problem = channelCardProblem(badCard);
    assert.equal(problem.ok, false);
    assert.equal(problem.code, 'bench/invalid-card');
  }
  assert.doesNotThrow(() => deviceUseVerdict(null));
  assert.equal(deviceUseVerdict(null).code, 'bench/invalid-binding');
});

test('回归：bench 冲突码封闭枚举全部可达（19 个原码 + 卡片校验码）', () => {
  const witness = {};
  const record = (name, result) => { witness[name] = result?.code ?? null; };
  record('unstable-device-id', createStableDeviceId({
    role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ABC123',
  }));
  record('duplicate-target', checkDuplicateTarget(
    { benchId: 'bench-a', projectKey: PROJECT_A, targetId: `esp32s3:${MAC}` },
    { benchId: 'bench-b', projectKey: PROJECT_A, targetId: `esp32s3:${MAC}` },
  ));
  record('duplicate-binding', validateBindings([serialBinding(), serialBinding()]));
  record('binding-conflict', ownershipConflictVerdict({
    existing: [{ hostEvidence: serialEvidence({ serial: 'ONE' }) }],
    candidate: [{ hostEvidence: serialEvidence({ serial: 'ONE' }) }],
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_A,
    existingBenchId: 'bench-a', candidateBenchId: 'bench-b',
  }));
  record('device-already-bound', ownershipConflictVerdict({
    existing: [{ hostEvidence: serialEvidence({ serial: 'ONE' }) }],
    candidate: [{ hostEvidence: serialEvidence({ serial: 'ONE' }) }],
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  }));
  record('device-ambiguous', candidateAmbiguityVerdict(['a', 'b']));
  record('identity-mismatch', identityEvidenceVerdict(
    serialId({ serial: 'X', vendorId: '1111', productId: '2222', instanceToken: 'i-1' }),
    serialId({ serial: 'X', vendorId: '3333', productId: '4444', instanceToken: 'i-1' }),
  ));
  record('device-in-use', deviceUseVerdict({ occupant: 'a', requester: 'b' }));
  record('target-unverified', resolveTargetId({}));
  record('scope-required', deriveBenchId({
    projectKey: '', profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: [],
  }));
  record('target-profile-unsupported', resolveTargetId({ targetId: 'arm-cortex-m:SERIAL' }));
  record('id-collision', verifyBenchId({
    projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, bindings: [],
    benchId: `bench-${'0'.repeat(32)}`,
  }));
  record('revision-conflict', compareExpectedRevision(1, 2));
  record('unsupported-binding-role', bindableRoleProblem('debug'));
  record('rtt-not-bindable', bindableRoleProblem('rtt'));
  record('secret-field-forbidden', validateBinding(sshBinding({ password: 'x' }), sshEvidence()));
  record('invalid-binding', validateBinding(null));
  record('invalid-bench', validateBenchRecord(null));
  record('invalid-credential-ref', validateBinding(sshBinding({ credentialRef: 'hunter2' }), sshEvidence()));
  record('invalid-card', channelCardProblem(null));

  const expectedWitness = {
    'unstable-device-id': BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
    'duplicate-target': BENCH_ERROR_CODES.DUPLICATE_TARGET,
    'duplicate-binding': BENCH_ERROR_CODES.DUPLICATE_BINDING,
    'binding-conflict': BENCH_ERROR_CODES.BINDING_CONFLICT,
    'device-already-bound': BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND,
    'device-ambiguous': BENCH_ERROR_CODES.DEVICE_AMBIGUOUS,
    'identity-mismatch': BENCH_ERROR_CODES.IDENTITY_MISMATCH,
    'device-in-use': BENCH_ERROR_CODES.DEVICE_IN_USE,
    'target-unverified': BENCH_ERROR_CODES.TARGET_UNVERIFIED,
    'scope-required': BENCH_ERROR_CODES.SCOPE_REQUIRED,
    'target-profile-unsupported': BENCH_ERROR_CODES.TARGET_PROFILE_UNSUPPORTED,
    'id-collision': BENCH_ERROR_CODES.ID_COLLISION,
    'revision-conflict': BENCH_ERROR_CODES.REVISION_CONFLICT,
    'unsupported-binding-role': BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE,
    'rtt-not-bindable': BENCH_ERROR_CODES.RTT_NOT_BINDABLE,
    'secret-field-forbidden': BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
    'invalid-binding': BENCH_ERROR_CODES.INVALID_BINDING,
    'invalid-bench': BENCH_ERROR_CODES.INVALID_BENCH,
    'invalid-credential-ref': BENCH_ERROR_CODES.INVALID_CREDENTIAL_REF,
    'invalid-card': BENCH_ERROR_CODES.INVALID_CARD,
  };
  for (const [name, code] of Object.entries(expectedWitness)) {
    assert.equal(witness[name], code, `冲突码 ${name} 应可达`);
  }
  // 枚举本身完全封闭：每个码都出现在见证列表里。
  assert.deepEqual([...BENCH_CONFLICT_CODES].sort(), [...Object.values(expectedWitness)].sort());
});

test('回归：Host 证据显式派生入口与冻结快照', () => {
  const evidence = serialEvidence({ vendorId: '303A', productId: '1001' });
  assert.equal(isHostEvidence(evidence), true);
  const id = createStableDeviceIdFromHostEvidence('serial', evidence);
  assert.equal(id.ok, true);
  assert.equal(id.stableDeviceId, `bench-v1:serial:usb-serial:${SERIAL}`);
  assert.equal(Object.isFrozen(id), true);
  assert.equal(id.hostEvidence, evidence);
  // 也支持 (hostEvidence, roleOrOptions) 顺序。
  const idReversed = createStableDeviceIdFromHostEvidence(evidence, 'serial');
  assert.equal(idReversed.stableDeviceId, id.stableDeviceId);
  const idOptions = createStableDeviceIdFromHostEvidence(evidence, { role: 'serial' });
  assert.equal(idOptions.stableDeviceId, id.stableDeviceId);
  const idFromRole = createStableDeviceIdFromHostEvidence(evidence);
  assert.equal(idFromRole.stableDeviceId, id.stableDeviceId);
  const noRoleEvidence = createHostEvidence({
    kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL,
  });
  assert.equal(createStableDeviceIdFromHostEvidence(noRoleEvidence).ok, false);
  const byObject = createStableDeviceId({ role: 'serial', hostEvidence: evidence });
  assert.equal(byObject.stableDeviceId, id.stableDeviceId);
  // 请求字段与 Host 证据冲突：identity-mismatch。
  const conflictingKind = createStableDeviceId({ role: 'serial', kind: 'usb-mac', hostEvidence: evidence });
  assert.equal(conflictingKind.code, 'bench/identity-mismatch');
  const conflictingSerial = createStableDeviceId({ role: 'serial', serial: 'OTHER', hostEvidence: evidence });
  assert.equal(conflictingSerial.code, 'bench/identity-mismatch');
  const conflictingAux = createStableDeviceId({ role: 'serial', vendorId: '1111', productId: '2222', hostEvidence: evidence });
  assert.equal(conflictingAux.code, 'bench/identity-mismatch');
  // 证据角色与请求角色冲突：identity-mismatch。
  const conflictingRole = createStableDeviceId({ role: 'target', hostEvidence: evidence });
  assert.equal(conflictingRole.code, 'bench/identity-mismatch');
  // 线索中的证据来源与稳定 ID 一致（可复用 Host 派生结果作为线索）。
  const eqFromResult = equivalenceKeys([id]);
  assert.equal(eqFromResult.ok, true);
  assert.ok(eqFromResult.keys.includes(`${EQUIVALENCE_KEY_PREFIX}:local:serial:303A:1001:${SERIAL}`));
});

test('回归二轮 P1-1/P1-2/P2/P3：Host issuer 边界、混合身份、容器与缺 VID/PID、卡片闭包与快照', () => {
  // T10：契约导出的 createHostEvidence 不铸币，忽略任何 capability 参数。
  const legalMintInput = {
    role: 'serial', kind: 'usb-serial', identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL, serial: SERIAL,
  };
  const contractStub = contractCreateHostEvidence(legalMintInput);
  assert.equal(contractStub.ok, false);
  assert.equal(contractStub.code, 'bench/host-issuer-required');
  assert.equal(contractStub.reason, 'host-issuer-required');
  assert.equal(isHostEvidence(contractStub), false);
  const contractStubWithCapability = contractCreateHostEvidence(legalMintInput, { capability: 'host-enumeration' });
  assert.equal(contractStubWithCapability.ok, false);
  assert.equal(contractStubWithCapability.code, 'bench/host-issuer-required');
  assert.equal(isHostEvidence(contractStubWithCapability), false);

  // P1-1 品牌防复制/防 Proxy/防 JSON 恢复。
  const genuineEvidence = serialEvidence({ serial: 'BRAND-REAL' });
  const hostSymbol = Object.getOwnPropertySymbols(genuineEvidence).find((item) => item.description?.includes('host-evidence'));
  assert.ok(hostSymbol);
  const reflected = {
    ok: true, kind: 'usb-serial', identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL,
    canonical: 'SPOOFED', role: 'serial', hostRef: null, fingerprintToken: null,
    vidPid: '1111:2222', instanceContext: 'spoofed', containerId: null, instanceToken: null, pnpInstance: null,
  };
  Object.defineProperty(reflected, hostSymbol, { value: true });
  Object.freeze(reflected);
  assert.equal(isHostEvidence(reflected), false);
  assert.equal(createStableDeviceId({ role: 'serial', hostEvidence: reflected }).ok, false);
  const proxiedEvidence = new Proxy(genuineEvidence, {
    get(target, key, receiver) { return Reflect.get(target, key, receiver); },
  });
  assert.equal(isHostEvidence(proxiedEvidence), false);
  assert.equal(createStableDeviceId({ role: 'serial', hostEvidence: proxiedEvidence }).ok, false);
  const jsonCloneEvidence = Object.freeze({ ...JSON.parse(JSON.stringify(genuineEvidence)) });
  assert.equal(isHostEvidence(jsonCloneEvidence), false);

  // P1-2 混合身份：stableDeviceId 不得借用另一份 Host 证据。
  const evidenceA = serialEvidence({ serial: 'HOST-A', vendorId: '1111', productId: '2222', instanceToken: 'i-same' });
  const idB = serialId({ serial: 'HOST-B', vendorId: '1111', productId: '2222', instanceToken: 'i-same' });
  const mixedVerdict = identityEvidenceVerdict({ stableDeviceId: idB.stableDeviceId, hostEvidence: evidenceA }, idB);
  assert.equal(mixedVerdict.ok, false);
  assert.equal(mixedVerdict.code, 'bench/identity-mismatch');
  assert.equal(mixedVerdict.reason, 'stable-id-evidence-mismatch');

  // T20：同 serial 同 VID/PID 但两侧 containerId 明确不同 → 不共享别名、不判已绑定。
  const distinctContainerVerdict = ownershipConflictVerdict({
    existing: [{ hostEvidence: serialEvidence({ serial: 'CLONE-CTX', vendorId: '1111', productId: '2222', containerId: CONTAINER }) }],
    candidate: [{ hostEvidence: serialEvidence({ serial: 'CLONE-CTX', vendorId: '1111', productId: '2222', containerId: CONTAINER_OTHER }) }],
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(distinctContainerVerdict.ok, true);
  assert.equal(distinctContainerVerdict.overlap, false);
  assert.deepEqual(distinctContainerVerdict.sharedKeys, []);
  const sameContainerVerdict = ownershipConflictVerdict({
    existing: [{ hostEvidence: serialEvidence({ serial: 'CLONE-CTX', vendorId: '1111', productId: '2222', containerId: CONTAINER }) }],
    candidate: [{ hostEvidence: serialEvidence({ serial: 'CLONE-CTX', vendorId: '1111', productId: '2222', containerId: CONTAINER }) }],
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(sameContainerVerdict.ok, false);
  assert.equal(sameContainerVerdict.code, 'bench/device-already-bound');

  // T21/T71：同 serial 但缺 VID/PID 无法证明不同 → 跨项目不得返回安全 disjoint。
  const missingVidVerdict = ownershipConflictVerdict({
    existing: [{ hostEvidence: serialEvidence({ serial: 'MISSING-VID', vendorId: '1111', productId: '2222', containerId: CONTAINER }) }],
    candidate: [{ hostEvidence: serialEvidence({ serial: 'MISSING-VID' }) }],
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(missingVidVerdict.ok, false);
  assert.equal(missingVidVerdict.code, 'bench/identity-mismatch');
  assert.equal(missingVidVerdict.reason, 'serial-context-incomplete');
  const pnpGapVerdict = ownershipConflictVerdict({
    existing: [{
      hostEvidence: createHostEvidence({
        role: 'serial', kind: 'usb-serial', identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL,
        serial: 'CROSS-INTERFACE', vendorId: '1111', productId: '2222', containerId: CONTAINER,
      }),
    }],
    candidate: [{
      hostEvidence: createHostEvidence({
        role: 'serial', kind: 'pnp-serial', identitySource: 'pnp-serial-verified', serial: 'CROSS-INTERFACE',
      }),
    }],
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(pnpGapVerdict.ok, false);
  assert.equal(pnpGapVerdict.reason, 'serial-context-incomplete');
  // 两侧 VID/PID 都非空且不同 → 明确不同设备，仍返回安全 disjoint。
  const distinctVidVerdict = ownershipConflictVerdict({
    existing: [{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL', vendorId: '1111', productId: '2222' }) }],
    candidate: [{ hostEvidence: serialEvidence({ serial: 'CLONE-SERIAL', vendorId: '3333', productId: '4444' }) }],
    existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(distinctVidVerdict.ok, true);
  assert.equal(distinctVidVerdict.overlap, false);

  // T73：反射 equivalence-result Symbol 的伪造对象与 spread 克隆都按登记表拒绝。
  const genuineEq = equivalenceKeys([{ hostEvidence: serialEvidence() }]);
  const eqSymbol = Object.getOwnPropertySymbols(genuineEq).find((item) => item.description?.includes('equivalence-result'));
  assert.ok(eqSymbol);
  const forgedEq = {
    ok: true,
    scope: 'local',
    keys: Object.freeze([...genuineEq.keys]),
    canonicalKey: genuineEq.canonicalKey,
    ownershipKey: genuineEq.ownershipKey,
  };
  Object.defineProperty(forgedEq, eqSymbol, { value: true });
  Object.freeze(forgedEq);
  const forgedEqVerdict = ownershipConflictVerdict({
    existing: forgedEq, candidate: forgedEq, existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(forgedEqVerdict.ok, false);
  assert.equal(forgedEqVerdict.code, 'bench/unstable-device-id');
  const clonedEqVerdict = ownershipConflictVerdict({
    existing: { ...genuineEq }, candidate: { ...genuineEq }, existingProjectKey: PROJECT_A, candidateProjectKey: PROJECT_B,
  });
  assert.equal(clonedEqVerdict.ok, false);
  assert.equal(clonedEqVerdict.code, 'bench/unstable-device-id');

  // T54/T55/T56：details 自有 __proto__ 保持数据属性；撤销 Proxy/抛错 length 不泄漏原生异常。
  const protoDetails = JSON.parse('{"__proto__":{"reason":"inherited","polluted":true}}');
  const protoFailure = benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'proto', protoDetails, 'own-reason');
  assert.equal(Object.getPrototypeOf(protoFailure.details), Object.prototype);
  assert.equal(Object.hasOwn(protoFailure.details, '__proto__'), true);
  assert.equal(protoFailure.details.reason, 'own-reason');
  assert.equal(({}).polluted, undefined);
  assert.doesNotThrow(() => JSON.stringify(protoFailure));
  const serializedProto = JSON.parse(JSON.stringify(protoFailure));
  assert.equal(serializedProto.details.reason, 'own-reason');
  assert.equal(Object.hasOwn(serializedProto.details, '__proto__'), true);
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  const revokedFailure = benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'revoked', { nested: revocable.proxy });
  assert.equal(revokedFailure.ok, false);
  const throwingLengthArray = new Proxy([], {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('length trap');
      return Reflect.get(target, key, receiver);
    },
  });
  const lengthFailure = benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'proxy', { nested: throwingLengthArray });
  assert.equal(lengthFailure.ok, false);

  // T58/T59/T60：公开派生入口遇抛错 getter 返回结构化失败，不抛原生异常。
  const deriveBaseInput = {
    projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial', 'probe'], verified: true,
  };
  const saltInput = { ...deriveBaseInput };
  Object.defineProperty(saltInput, 'boom', { enumerable: true, get() { throw new Error('spread'); } });
  const saltResult = deriveBenchIdWithSalt(saltInput, 0);
  assert.equal(saltResult.ok, false);
  const rttInput = {
    debugSessionRef: 'debug-session-1', targetRef: `esp32s3:${MAC}`,
    probeProtocolSupportsRtt: true, debugSessionActive: true, targetVerified: true, controlBlockFound: true,
  };
  Object.defineProperty(rttInput, 'debugSessionActive', { enumerable: true, get() { throw new Error('getter'); } });
  const rttCard = deriveRttChannel(rttInput);
  assert.equal(rttCard.available, false);
  assert.equal(channelCardProblem(rttCard), null);
  const sshInput = sshStatusInput();
  Object.defineProperty(sshInput, 'reachable', { enumerable: true, get() { throw new Error('getter'); } });
  const sshCard = deriveSshStatus(sshInput);
  assert.equal(sshCard.controllable, false);
  assert.equal(channelCardProblem(sshCard), null);

  // T61/T62/T63：卡片数组方法覆盖、通道能力/动作一致性、未知字段闭包。
  const onlineRtt = deriveRttChannel({
    debugSessionRef: 'debug-session-1', targetRef: `esp32s3:${MAC}`,
    probeProtocolSupportsRtt: true, debugSessionActive: true, targetVerified: true, controlBlockFound: true,
  });
  const overriddenCard = { ...onlineRtt, verifiedCapabilities: [...onlineRtt.verifiedCapabilities] };
  Object.defineProperty(overriddenCard.verifiedCapabilities, 'some', { value: 1 });
  const overriddenProblem = channelCardProblem(overriddenCard);
  assert.equal(overriddenProblem.code, BENCH_ERROR_CODES.INVALID_CARD);
  const sshShapedRtt = {
    ...onlineRtt, channel: 'ssh', verifiedCapabilities: ['rtt'], unverifiedCapabilities: [],
    availableActions: ['rtt-read', 'rtt-write'], preconditions: [],
  };
  assert.notEqual(channelCardProblem(sshShapedRtt), null);
  const serialShapedBogus = {
    ...onlineRtt, channel: 'serial', verifiedCapabilities: ['bogus'], unverifiedCapabilities: [],
    availableActions: ['bogus-action'], preconditions: [],
  };
  assert.notEqual(channelCardProblem(serialShapedBogus), null);
  const unknownFieldCard = { ...deriveRttChannel({}), unexpectedPrivilege: true };
  assert.notEqual(channelCardProblem(unknownFieldCard), null);

  // T64/T65：动态 Proxy 冻结快照不得缺必填字段。
  for (let cut = 1; cut <= 20; cut += 1) {
    let reads = 0;
    const bindingProxy = new Proxy(serialBinding(), {
      get(target, key, receiver) {
        if (key === 'role') {
          reads += 1;
          if (reads === cut) throw new Error('dynamic role');
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const bindingResult = validateBinding(bindingProxy, serialEvidence());
    assert.equal(bindingResult.ok, true);
    assert.equal(bindingResult.binding.role, 'serial');
    assert.equal(Object.isFrozen(bindingResult.binding), true);
  }
  for (let cut = 1; cut <= 40; cut += 1) {
    let reads = 0;
    const recordProxy = new Proxy(benchRecord(), {
      get(target, key, receiver) {
        if (key === 'benchId') {
          reads += 1;
          if (reads === cut) throw new Error('dynamic bench');
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const recordResult = validateBenchRecord(recordProxy, [serialEvidence(), macEvidence('probe')]);
    assert.equal(recordResult.ok, true);
    assert.equal(recordResult.bench.benchId, BASE_BENCH_ID);
    assert.equal(Object.isFrozen(recordResult.bench), true);
  }

  // m4 变异杀点：同 benchId/projectKey/targetId/roles 仅 profileRef 不同必须命中指纹碰撞分支。
  const collisionExisting = {
    benchId: BASE_BENCH_ID,
    projectKey: PROJECT_A,
    targetId: `esp32s3:${MAC}`,
    profileRef: 'esp32s3',
    bindings: [{ role: 'serial' }, { role: 'probe' }],
  };
  const profileOnlyCandidate = { ...collisionExisting, profileRef: 'stm32u5a5' };
  const sameDerived = deriveBenchIdFromRecordFields(profileOnlyCandidate, { allowProfileMismatch: true });
  assert.equal(sameDerived.ok, true);
  assert.equal(sameDerived.benchId, BASE_BENCH_ID);
  const profileCollision = checkBenchIdCollision([collisionExisting], profileOnlyCandidate);
  assert.equal(profileCollision.ok, false);
  assert.equal(profileCollision.code, 'bench/id-collision');
  assert.equal(profileCollision.reason, 'bench-id-collision');
});

test('回归 item348：identityEvidenceVerdict 仅信任 Host 证据/派生快照，createStableDeviceId 禁止调用方补 VID/PID', () => {
  const ITEM_SERIAL = 'ITEM348-SERIAL-0001';
  const makeSerialEvidence = (overrides = {}) => createHostEvidence({
    role: 'serial',
    kind: 'usb-serial',
    identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL,
    serial: ITEM_SERIAL,
    vendorId: '303A',
    productId: '1001',
    instanceToken: 'item348-i-1',
    ...overrides,
  });
  const hostA = makeSerialEvidence();
  const hostB = makeSerialEvidence();
  assert.equal(hostA.ok, true, JSON.stringify(hostA));
  assert.equal(hostB.ok, true, JSON.stringify(hostB));
  const hostDerivedA = createStableDeviceId({ role: 'serial', hostEvidence: hostA });
  const hostDerivedB = createStableDeviceId({ role: 'serial', hostEvidence: hostB });
  assert.equal(hostDerivedA.ok, true, JSON.stringify(hostDerivedA));
  assert.equal(hostDerivedB.ok, true, JSON.stringify(hostDerivedB));
  const stableId = hostDerivedA.stableDeviceId;

  // 正控 1：两份完整真 Host issuer 证据直接比对。
  const fullHost = identityEvidenceVerdict(hostA, hostB);
  assert.equal(fullHost.ok, true, JSON.stringify(fullHost));
  assert.equal(fullHost.contextVerified, true);
  assert.equal(fullHost.vidPidMatched, true);
  assert.equal(fullHost.instanceMatched, true);
  // 正控 2：两份真 Host 派生的稳定 ID 结果（私有 WeakSet/WeakMap 登记路径）。
  const derivedPositive = identityEvidenceVerdict(hostDerivedA, hostDerivedB);
  assert.equal(derivedPositive.ok, true, JSON.stringify(derivedPositive));
  assert.equal(derivedPositive.contextVerified, true);
  assert.equal(derivedPositive.vidPid, '303A:1001');

  // 普通记录顶层自报相同 VID/PID + instanceToken：只能结构匹配，绝不可信。
  const plainTopLevel = { stableDeviceId: stableId, vidPid: '303A:1001', instanceToken: 'item348-i-1' };
  const plainTopVerdict = identityEvidenceVerdict(plainTopLevel, plainTopLevel);
  assert.equal(plainTopVerdict.ok, false);
  assert.equal(plainTopVerdict.contextVerified, false);
  assert.equal(plainTopVerdict.details.contextVerified, false);
  assert.equal(plainTopVerdict.reason, 'host-evidence-required');
  assert.equal(plainTopVerdict.details.structureMatched, true);
  assert.equal(plainTopVerdict.details.vidPidMatched, true);
  assert.equal(plainTopVerdict.details.instanceMatched, true);

  // 普通记录 auxiliary.vidPid + auxiliary.instanceContext 自报相同：不可信。
  const plainAuxiliary = {
    stableDeviceId: stableId,
    auxiliary: { vidPid: '303A:1001', instanceContext: 'instance:ITEM348-I-1' },
  };
  const plainAuxVerdict = identityEvidenceVerdict(plainAuxiliary, plainAuxiliary);
  assert.equal(plainAuxVerdict.ok, false);
  assert.equal(plainAuxVerdict.contextVerified, false);
  assert.equal(plainAuxVerdict.details.contextVerified, false);
  assert.equal(plainAuxVerdict.reason, 'host-evidence-required');

  // 普通记录任意非规范化 auxiliary.instanceContext 文本：只可结构匹配，不得升级为已验证。
  const plainArbitrary = {
    stableDeviceId: stableId,
    auxiliary: { vidPid: '303A:1001', instanceContext: 'caller-declared-context' },
  };
  const plainArbitraryVerdict = identityEvidenceVerdict(plainArbitrary, plainArbitrary);
  assert.equal(plainArbitraryVerdict.ok, false);
  assert.equal(plainArbitraryVerdict.contextVerified, false);
  assert.equal(plainArbitraryVerdict.details.contextVerified, false);
  assert.equal(plainArbitraryVerdict.reason, 'host-evidence-required');
  const hostVsArbitrary = identityEvidenceVerdict(hostA, plainArbitrary);
  assert.equal(hostVsArbitrary.ok, false);
  assert.equal(hostVsArbitrary.reason, 'instance-mismatch');
  assert.equal(hostVsArbitrary.contextVerified, false);
  assert.equal(hostVsArbitrary.details.contextVerified, false);

  // 普通记录自报相同 container 上下文：不可信。
  const containerHostA = makeSerialEvidence({ serial: 'ITEM348-CONTAINER-0001', containerId: CONTAINER, instanceToken: undefined });
  const containerHostB = makeSerialEvidence({ serial: 'ITEM348-CONTAINER-0001', containerId: CONTAINER_OTHER, instanceToken: undefined });
  assert.equal(containerHostA.ok, true, JSON.stringify(containerHostA));
  assert.equal(containerHostB.ok, true, JSON.stringify(containerHostB));
  const containerIdA = createStableDeviceId({ role: 'serial', hostEvidence: containerHostA });
  assert.equal(containerIdA.ok, true);
  const plainContainer = {
    stableDeviceId: containerIdA.stableDeviceId,
    auxiliary: { vidPid: '303A:1001', containerId: CONTAINER },
  };
  const plainContainerVerdict = identityEvidenceVerdict(plainContainer, plainContainer);
  assert.equal(plainContainerVerdict.ok, false);
  assert.equal(plainContainerVerdict.contextVerified, false);
  assert.equal(plainContainerVerdict.details.contextVerified, false);
  assert.equal(plainContainerVerdict.reason, 'host-evidence-required');

  // 混合输入：Host 证据 vs 相同字段普通记录 → 拒绝可信验证（host-evidence-required）。
  const mixedMatch = identityEvidenceVerdict(hostA, plainTopLevel);
  assert.equal(mixedMatch.ok, false);
  assert.equal(mixedMatch.contextVerified, false);
  assert.equal(mixedMatch.details.contextVerified, false);
  assert.equal(mixedMatch.reason, 'host-evidence-required');
  assert.equal(mixedMatch.details.structureMatched, true);
  assert.equal(mixedMatch.details.expectedProvenance, 'host-evidence');
  assert.equal(mixedMatch.details.observedProvenance, 'plain');

  // 混合输入：普通侧字段缺失/不同仍按原有明确错误码 fail-closed。
  const mixedMissingVid = identityEvidenceVerdict(hostA, { stableDeviceId: stableId });
  assert.equal(mixedMissingVid.ok, false);
  assert.equal(mixedMissingVid.reason, 'vid-pid-context-unverified');
  assert.equal(mixedMissingVid.contextVerified, false);
  assert.equal(mixedMissingVid.details.contextVerified, false);
  const mixedDifferentVid = identityEvidenceVerdict(hostA, {
    stableDeviceId: stableId, vidPid: '0483:5740', instanceToken: 'item348-i-1',
  });
  assert.equal(mixedDifferentVid.ok, false);
  assert.equal(mixedDifferentVid.reason, 'vid-pid-mismatch');
  assert.equal(mixedDifferentVid.contextVerified, false);
  assert.equal(mixedDifferentVid.details.contextVerified, false);

  // 实例不相等：普通-普通、Host-普通、真 Host container A vs B，details 不得再出现 contextVerified:true。
  const plainOtherInstance = { stableDeviceId: stableId, vidPid: '303A:1001', instanceToken: 'item348-i-2' };
  const plainPlainInstance = identityEvidenceVerdict(plainTopLevel, plainOtherInstance);
  assert.equal(plainPlainInstance.ok, false);
  assert.equal(plainPlainInstance.reason, 'instance-mismatch');
  assert.equal(plainPlainInstance.contextVerified, false);
  assert.equal(plainPlainInstance.details.contextVerified, false);
  const hostPlainInstance = identityEvidenceVerdict(hostA, plainOtherInstance);
  assert.equal(hostPlainInstance.ok, false);
  assert.equal(hostPlainInstance.reason, 'instance-mismatch');
  assert.equal(hostPlainInstance.contextVerified, false);
  assert.equal(hostPlainInstance.details.contextVerified, false);
  const hostContainerInstance = identityEvidenceVerdict(containerHostA, containerHostB);
  assert.equal(hostContainerInstance.ok, false);
  assert.equal(hostContainerInstance.reason, 'instance-mismatch');
  assert.equal(hostContainerInstance.contextVerified, false);
  assert.equal(hostContainerInstance.details.contextVerified, false);
  const hostVsPlainContainerB = identityEvidenceVerdict(containerHostA, {
    stableDeviceId: containerIdA.stableDeviceId,
    auxiliary: { vidPid: '303A:1001', containerId: CONTAINER_OTHER },
  });
  assert.equal(hostVsPlainContainerB.ok, false);
  assert.equal(hostVsPlainContainerB.reason, 'instance-mismatch');
  assert.equal(hostVsPlainContainerB.contextVerified, false);
  assert.equal(hostVsPlainContainerB.details.contextVerified, false);

  // 缺字段/不同 VID/PID 继续 fail-closed；两份真 Host 证据都缺 VID/PID 仍 vid-pid-context-unverified。
  const partialHostA = makeSerialEvidence({ serial: 'ITEM348-PARTIAL-0001', vendorId: undefined, productId: undefined });
  const partialHostB = makeSerialEvidence({ serial: 'ITEM348-PARTIAL-0001', vendorId: undefined, productId: undefined });
  assert.equal(partialHostA.ok, true, JSON.stringify(partialHostA));
  assert.equal(partialHostA.vidPid, null);
  assert.equal(partialHostB.ok, true, JSON.stringify(partialHostB));
  const partialHostVerdict = identityEvidenceVerdict(partialHostA, partialHostB);
  assert.equal(partialHostVerdict.ok, false);
  assert.equal(partialHostVerdict.reason, 'vid-pid-context-unverified');
  assert.equal(partialHostVerdict.contextVerified, false);
  assert.equal(partialHostVerdict.details.contextVerified, false);
  const diffHostVid = identityEvidenceVerdict(
    makeSerialEvidence({ vendorId: '303A', productId: '1001' }),
    makeSerialEvidence({ vendorId: '0483', productId: '5740' }),
  );
  assert.equal(diffHostVid.ok, false);
  assert.equal(diffHostVid.reason, 'vid-pid-mismatch');
  assert.equal(diffHostVid.contextVerified, false);
  const missingInstanceHost = identityEvidenceVerdict(
    makeSerialEvidence({ instanceToken: undefined }),
    makeSerialEvidence({ instanceToken: undefined }),
  );
  assert.equal(missingInstanceHost.ok, false);
  assert.equal(missingInstanceHost.reason, 'instance-context-unverified');
  assert.equal(missingInstanceHost.contextVerified, false);
  assert.equal(missingInstanceHost.details.contextVerified, false);

  // 调用方补值：Host 证据缺 VID/PID 时绝不用调用方值覆盖 auxiliary.vidPid。
  const filledA = createStableDeviceId({ role: 'serial', hostEvidence: partialHostA, vendorId: '303A', productId: '1001' });
  const filledB = createStableDeviceId({ role: 'serial', hostEvidence: partialHostB, vendorId: '303A', productId: '1001' });
  assert.equal(filledA.ok, true, JSON.stringify(filledA));
  assert.equal(filledB.ok, true, JSON.stringify(filledB));
  assert.equal(filledA.auxiliary.vidPid, null);
  assert.equal(filledA.hostEvidence.vidPid, null);
  assert.equal(filledA.declaredAuxiliary.vidPid, '303A:1001');
  assert.equal(filledA.declaredAuxiliary.verified, false);
  const filledVerdict = identityEvidenceVerdict(filledA, filledB);
  assert.equal(filledVerdict.ok, false);
  assert.equal(filledVerdict.code, BENCH_ERROR_CODES.IDENTITY_MISMATCH);
  assert.equal(filledVerdict.reason, 'vid-pid-context-unverified');
  assert.equal(filledVerdict.contextVerified, false);
  assert.equal(filledVerdict.details.contextVerified, false);
  const filledVsPlain = identityEvidenceVerdict(filledA, {
    stableDeviceId: filledA.stableDeviceId,
    auxiliary: { vidPid: '303A:1001', instanceContext: 'instance:ITEM348-I-1' },
  });
  assert.equal(filledVsPlain.ok, false);
  assert.equal(filledVsPlain.reason, 'vid-pid-context-unverified');
  assert.equal(filledVsPlain.contextVerified, false);
  assert.equal(filledVsPlain.details.contextVerified, false);

  // Host 有值时可检出调用方冲突；调用方一致值不写 declaredAuxiliary。
  const hostConflict = createStableDeviceId({ role: 'serial', hostEvidence: hostA, vendorId: '0483', productId: '5740' });
  assert.equal(hostConflict.ok, false);
  assert.equal(hostConflict.reason, 'vid-pid-mismatch');
  const hostMatch = createStableDeviceId({ role: 'serial', hostEvidence: hostA, vendorId: '303A', productId: '1001' });
  assert.equal(hostMatch.ok, true);
  assert.equal(hostMatch.auxiliary.vidPid, '303A:1001');
  assert.equal(hostMatch.declaredAuxiliary, undefined);

  // 无 hostEvidence 只给普通字段：仍不能直接铸造稳定 ID。
  const callerOnly = createStableDeviceId({
    role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial',
    serial: ITEM_SERIAL, vendorId: '303A', productId: '1001', instanceToken: 'item348-i-1',
  });
  assert.equal(callerOnly.ok, false);
  assert.equal(callerOnly.code, 'bench/unstable-device-id');
  assert.equal(callerOnly.reason, 'identity-source-not-host-evidence');

  // 不可伪造派生来源：spread 副本与普通外层 hostEvidence 包装都不构成可信上下文。
  const spreadCopy = { ...hostDerivedA };
  const spreadVsDerived = identityEvidenceVerdict(spreadCopy, hostDerivedB);
  assert.equal(spreadVsDerived.ok, false);
  assert.equal(spreadVsDerived.reason, 'host-evidence-required');
  assert.equal(spreadVsDerived.contextVerified, false);
  assert.equal(spreadVsDerived.details.contextVerified, false);
  const wrappedEvidence = { stableDeviceId: stableId, hostEvidence: hostA };
  const wrappedVsHost = identityEvidenceVerdict(wrappedEvidence, hostA);
  assert.equal(wrappedVsHost.ok, false);
  assert.equal(wrappedVsHost.reason, 'host-evidence-required');
  assert.equal(wrappedVsHost.contextVerified, false);
  assert.equal(wrappedVsHost.details.contextVerified, false);
  const wrappedMismatch = identityEvidenceVerdict(wrappedEvidence, {
    stableDeviceId: 'bench-v1:serial:usb-serial:OTHER', hostEvidence: hostA,
  });
  assert.equal(wrappedMismatch.ok, false);
  assert.equal(wrappedMismatch.code, 'bench/identity-mismatch');
  assert.equal(wrappedMismatch.contextVerified, false);
});

test('回归 review 6581353111：identityEvidenceVerdict 异常路径失败结果顶层与 details 均带 contextVerified:false', () => {
  const evidence = createHostEvidence({
    role: 'serial', kind: 'usb-serial', identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL,
    serial: 'REVIEW-VERDICT-SERIAL', vendorId: '303A', productId: '1001', instanceToken: 'review-verdict-i-1',
  });
  const derived = createStableDeviceId({ role: 'serial', hostEvidence: evidence });
  assert.equal(derived.ok, true);
  const stableId = derived.stableDeviceId;
  const throwingGetter = (obj, key, message) => {
    Object.defineProperty(obj, key, { enumerable: true, configurable: true, get() { throw new Error(message); } });
    return obj;
  };
  const assertUnverifiedFailure = (label, run) => {
    let value;
    assert.doesNotThrow(() => { value = run(); }, `${label} leaked a native exception`);
    assert.equal(value !== null && typeof value === 'object', true, `${label} must return a structured failure`);
    assert.equal(value.ok, false, `${label} must fail closed`);
    assert.equal(Object.hasOwn(value, 'contextVerified'), true, `${label} top-level contextVerified is missing`);
    assert.equal(value.contextVerified, false, `${label} top-level contextVerified must be false`);
    assert.equal(value.details !== null && typeof value.details === 'object', true, `${label} details must be an object`);
    assert.equal(Object.hasOwn(value.details, 'contextVerified'), true, `${label} details.contextVerified is missing`);
    assert.equal(value.details.contextVerified, false, `${label} details.contextVerified must be false`);
    return value;
  };

  // 1) 已撤销 Proxy（expected / observed 两侧）。
  const revoked = Proxy.revocable({ stableDeviceId: stableId }, {});
  revoked.revoke();
  const revokedExpected = assertUnverifiedFailure('revoked Proxy (expected)', () => (
    identityEvidenceVerdict(revoked.proxy, evidence)
  ));
  assert.equal(revokedExpected.code, BENCH_ERROR_CODES.IDENTITY_MISMATCH);
  assert.equal(revokedExpected.reason, 'identity-evidence-unreadable');
  const revokedObserved = assertUnverifiedFailure('revoked Proxy (observed)', () => (
    identityEvidenceVerdict(evidence, revoked.proxy)
  ));
  assert.equal(revokedObserved.code, BENCH_ERROR_CODES.IDENTITY_MISMATCH);
  assert.equal(revokedObserved.reason, 'identity-evidence-unreadable');

  // 2) 顶层抛错 getter。
  const topGetter = throwingGetter({ stableDeviceId: stableId }, 'hostEvidence', 'review-top-getter');
  const topGetterVerdict = assertUnverifiedFailure('top-level throwing getter', () => (
    identityEvidenceVerdict(topGetter, evidence)
  ));
  assert.equal(topGetterVerdict.code, BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID);
  assert.equal(topGetterVerdict.reason, 'invalid-evidence');

  // 3) 合法派生 ID + 嵌套 auxiliary.vidPid 抛错 getter。
  const nestedAux = { stableDeviceId: stableId, auxiliary: {} };
  throwingGetter(nestedAux.auxiliary, 'vidPid', 'review-nested-vidPid-getter');
  const nestedVerdict = assertUnverifiedFailure('derived ID + nested auxiliary.vidPid throwing getter', () => (
    identityEvidenceVerdict(nestedAux, evidence)
  ));
  assert.equal(nestedVerdict.code, BENCH_ERROR_CODES.IDENTITY_MISMATCH);
  assert.equal(nestedVerdict.reason, 'identity-evidence-unreadable');
});

/* ─────────────────────────── E01–E14 原生异常泄漏收口与全导出敌意 fuzz ─────────────────────────── */

import * as benchContractExports from '../host/bench-contract.js';
import * as benchIdentityExports from '../host/bench-identity.js';
import * as hostEvidenceExports from '../host/bench-host-evidence.js';
import * as hostIssuerExports from '../host/bench-host-issuer.js';

test('回归 E01–E14：公开入口异常边界全部返回结构化失败，零原生异常泄漏', () => {
  const defineThrowingGetter = (obj, key, message) => {
    Object.defineProperty(obj, key, { enumerable: true, configurable: true, get() { throw new Error(message); } });
    return obj;
  };
  const lengthTrapArray = (label) => new Proxy([], {
    get(target, key, receiver) {
      if (key === 'length') throw new Error(label);
      return Reflect.get(target, key, receiver);
    },
  });
  const MAC = 'AA:BB:CC:DD:EE:01';
  const baseCtx = {
    projectKey: 'project-alpha', profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'], verified: true,
  };
  const fuzzIssuerEvidence = hostIssuerExports.createHostEvidence({
    role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'X',
  });

  const probes = [
    ['E01_resolveTargetId_getter', () => benchContractExports.resolveTargetId(
      defineThrowingGetter({ verified: true }, 'targetId', 'target-id-getter'),
    ), (v) => v.ok === false && v.code === BENCH_ERROR_CODES.TARGET_UNVERIFIED],
    ['E02_createStableDeviceId_getter', () => benchIdentityExports.createStableDeviceId(
      defineThrowingGetter({ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'X' }, 'role', 'role-getter'),
    ), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E03_equivalenceKeys_array_length_proxy', () => benchIdentityExports.equivalenceKeys(
      lengthTrapArray('clues-length'),
    ), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E04_equivalenceKeys_options_getter', () => benchIdentityExports.equivalenceKeys(
      [{ hostEvidence: fuzzIssuerEvidence }],
      defineThrowingGetter({}, 'executionHostRef', 'options-getter'),
    ), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E05_equivalenceKeys_clue_index_getter', () => {
      const clues = [];
      Object.defineProperty(clues, '0', { enumerable: true, get() { throw new Error('clue-index-getter'); } });
      clues.length = 1;
      return benchIdentityExports.equivalenceKeys(clues);
    }, (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E06_identityEvidenceVerdict_item_getter', () => benchIdentityExports.identityEvidenceVerdict(
      defineThrowingGetter({ stableDeviceId: 'bench-v1:serial:usb-serial:X' }, 'hostEvidence', 'evidence-getter'),
      'bench-v1:serial:usb-serial:X',
    ), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E07_candidateAmbiguityVerdict_revoked_array', () => {
      const revocable = Proxy.revocable([], {});
      revocable.revoke();
      return benchContractExports.candidateAmbiguityVerdict(revocable.proxy);
    }, (v) => v.ok === false && v.code === BENCH_ERROR_CODES.DEVICE_AMBIGUOUS],
    ['E08_candidateAmbiguityVerdict_array_length_proxy', () => benchContractExports.candidateAmbiguityVerdict(
      lengthTrapArray('candidates-length'),
    ), (v) => v.ok === false && v.code === BENCH_ERROR_CODES.DEVICE_AMBIGUOUS],
    ['E09_candidateAmbiguityVerdict_item_getter', () => benchContractExports.candidateAmbiguityVerdict([
      defineThrowingGetter({}, 'candidateId', 'candidate-id-getter'),
    ]), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E10_checkBenchIdCollision_candidate_getter', () => benchContractExports.checkBenchIdCollision(
      [], defineThrowingGetter({}, 'benchId', 'bench-id-getter'),
    ), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E11_checkDuplicateTarget_candidate_getter', () => benchContractExports.checkDuplicateTarget(
      [], defineThrowingGetter({}, 'targetId', 'duplicate-target-getter'),
    ), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E12_deviceUseVerdict_input_getter', () => benchContractExports.deviceUseVerdict(
      defineThrowingGetter({}, 'occupant', 'occupant-getter'),
    ), (v) => v.ok === false && v.code === BENCH_ERROR_CODES.DEVICE_IN_USE],
    ['E13_resolveBenchIdCollision_input_getter', () => benchIdentityExports.resolveBenchIdCollision(
      defineThrowingGetter({ ...baseCtx }, 'projectKey', 'project-key-getter'), [], 2,
    ), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
    ['E14_resolveBenchIdCollision_array_length_proxy', () => benchIdentityExports.resolveBenchIdCollision(
      { ...baseCtx }, lengthTrapArray('existing-length'), 2,
    ), (v) => v.ok === false && BENCH_CONFLICT_CODES.includes(v.code)],
  ];

  for (const [id, run, isExpectedFailure] of probes) {
    let value;
    assert.doesNotThrow(() => { value = run(); }, id);
    assert.ok(value !== null && typeof value === 'object', `${id} must return a structured result`);
    assert.equal(value.ok, false, `${id} must fail closed`);
    assert.equal(isExpectedFailure(value), true, `${id} returned unexpected failure shape: ${JSON.stringify(value)}`);
  }
});

test('访问器边界：快照与公开入口拒绝非抛错 getter 且绝不执行 getter（reads === 0）', () => {
  const ACCESSOR_MAC = 'AA:BB:CC:DD:EE:01';
  const ACCESSOR_CONTAINER = '{12345678-1234-1234-1234-123456789ABC}';
  const evidence = hostIssuerExports.createHostEvidence({
    role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ACCESSOR-SERIAL-1',
    vendorId: '303A', productId: '1001', instanceToken: 'ACCESSOR-INST-1',
  });
  const stableId = benchIdentityExports.createStableDeviceId({ role: 'serial', hostEvidence: evidence }).stableDeviceId;
  const binding = { role: 'serial', stableDeviceId: stableId, identitySource: 'usb-descriptor-serial' };
  const deriveInput = {
    projectKey: 'project-alpha', profileRef: 'esp32s3', targetId: `esp32s3:${ACCESSOR_MAC}`, roles: ['serial'], verified: true,
  };
  const derived = benchContractExports.deriveBenchId(deriveInput);
  const record = {
    benchId: derived.benchId, projectKey: 'project-alpha', targetId: `esp32s3:${ACCESSOR_MAC}`,
    alias: 'accessor-bench', profileRef: 'esp32s3', bindings: [{ role: 'serial' }], bindingRevision: 0,
  };
  const otherDerived = benchContractExports.deriveBenchId({ ...deriveInput, projectKey: 'project-beta' });
  const otherRecord = { ...record, projectKey: 'project-beta', benchId: otherDerived.benchId };

  const withGetter = (base, key, legalValue, onRead) => {
    const obj = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
    Object.defineProperty(obj, key, { enumerable: true, configurable: true, get() { onRead(); return legalValue; } });
    return obj;
  };
  const withIndexGetter = (items, index, legalValue, onRead) => {
    const arr = [...items];
    while (arr.length <= index) arr.push(undefined);
    Object.defineProperty(arr, String(index), { enumerable: true, configurable: true, get() { onRead(); return legalValue; } });
    return arr;
  };
  const expectRejectNoRead = (label, run) => {
    let reads = 0;
    let value;
    assert.doesNotThrow(() => { value = run(() => { reads += 1; }); }, `${label} threw a native exception`);
    assert.equal(reads, 0, `${label} executed a non-throwing accessor getter`);
    assert.equal(value !== null && typeof value === 'object' && value.ok === false, true, `${label} must fail closed: ${JSON.stringify(value)}`);
    return value;
  };

  // 1) 专家 accessor-boundary-probe 的 6 个观察场景。
  const recordSnap = expectRejectNoRead('snapshotRecordData reject non-throwing getter', (read) => (
    benchContractExports.snapshotRecordData(withGetter({}, 'a', 1, read), { accessors: 'reject' })
  ));
  assert.equal(recordSnap.field, 'a');
  const topSnap = expectRejectNoRead('snapshotTopFields reject non-throwing getter', (read) => (
    benchContractExports.snapshotTopFields(withGetter({}, 'a', 1, read), 'reject')
  ));
  assert.equal(topSnap.field, 'a');
  const arraySnap = expectRejectNoRead('snapshotArrayData reject non-throwing getter', (read) => (
    benchContractExports.snapshotArrayData(withIndexGetter([], 0, 'a', read), { accessors: 'reject' })
  ));
  assert.equal(arraySnap.field, '0');
  const targetResult = expectRejectNoRead('resolveTargetId non-throwing accessors', (read) => {
    const input = withGetter({}, 'targetId', `esp32s3:${ACCESSOR_MAC}`, read);
    Object.defineProperty(input, 'verified', { enumerable: true, configurable: true, get() { read(); return true; } });
    return benchContractExports.resolveTargetId(input);
  });
  assert.equal(targetResult.code, BENCH_ERROR_CODES.TARGET_UNVERIFIED);
  const verdict = expectRejectNoRead('deviceUseVerdict non-throwing accessor', (read) => (
    benchContractExports.deviceUseVerdict(withGetter({}, 'occupant', null, read))
  ));
  assert.equal(verdict.code, BENCH_ERROR_CODES.DEVICE_IN_USE);
  const instance = expectRejectNoRead('normalizeHostInstanceContext non-throwing accessor', (read) => (
    benchContractExports.normalizeHostInstanceContext(withGetter({}, 'containerId', ACCESSOR_CONTAINER, read))
  ));
  assert.equal(instance.code, BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID);

  // 2) 其余使用 reject 快照的公开入口：getter 返回合法值也不得执行。
  expectRejectNoRead('snapshotRecordList array item accessor', (read) => (
    benchContractExports.snapshotRecordList([withGetter({}, 'a', 1, read)], { accessors: 'reject' })
  ));
  expectRejectNoRead('snapshotRecordList single object accessor', (read) => (
    benchContractExports.snapshotRecordList(withGetter({}, 'a', 1, read), { accessors: 'reject' })
  ));
  expectRejectNoRead('snapshotRecordList default accessors reject', (read) => (
    benchContractExports.snapshotRecordList([withGetter({}, 'a', 1, read)])
  ));
  expectRejectNoRead('snapshotRecordList index accessor', (read) => (
    benchContractExports.snapshotRecordList(withIndexGetter([], 0, record, read), { accessors: 'reject' })
  ));
  expectRejectNoRead('canonicalIdentityForKind accessor', (read) => (
    benchContractExports.canonicalIdentityForKind('usb-serial', withGetter({}, 'serial', 'ABC-1', read))
  ));
  expectRejectNoRead('canonicalBenchIdFromParts accessor', (read) => (
    benchContractExports.canonicalBenchIdFromParts(withGetter({
      projectKey: 'project-alpha', targetId: `esp32s3:${ACCESSOR_MAC}`, profileRef: 'esp32s3',
      roles: ['serial'], saltResult: { isZero: true, canonical: 0 },
    }, 'projectKey', 'project-alpha', read))
  ));
  expectRejectNoRead('candidateAmbiguityVerdict item accessor', (read) => (
    benchContractExports.candidateAmbiguityVerdict([withGetter({}, 'candidateId', 'candidate-a', read)])
  ));
  expectRejectNoRead('checkBenchIdCollision candidate accessor', (read) => (
    benchContractExports.checkBenchIdCollision([otherRecord], withGetter(record, 'benchId', record.benchId, read))
  ));
  expectRejectNoRead('checkBenchIdCollision existing array item accessor', (read) => (
    benchContractExports.checkBenchIdCollision([withGetter(otherRecord, 'benchId', otherRecord.benchId, read)], record)
  ));
  expectRejectNoRead('checkBenchIdCollision single existing accessor', (read) => (
    benchContractExports.checkBenchIdCollision(withGetter(otherRecord, 'benchId', otherRecord.benchId, read), record)
  ));
  expectRejectNoRead('checkDuplicateTarget candidate accessor', (read) => (
    benchContractExports.checkDuplicateTarget([otherRecord], withGetter(record, 'targetId', record.targetId, read))
  ));
  expectRejectNoRead('checkDuplicateTarget existing array item accessor', (read) => (
    benchContractExports.checkDuplicateTarget([withGetter(record, 'targetId', record.targetId, read)], record)
  ));
  expectRejectNoRead('checkDuplicateTarget single existing accessor', (read) => (
    benchContractExports.checkDuplicateTarget(withGetter(record, 'targetId', record.targetId, read), record)
  ));
  expectRejectNoRead('resolveBenchIdCollision derive input accessor', (read) => (
    benchIdentityExports.resolveBenchIdCollision(withGetter(deriveInput, 'projectKey', 'project-alpha', read), [otherRecord], 2)
  ));
  expectRejectNoRead('resolveBenchIdCollision existing array item accessor', (read) => (
    benchIdentityExports.resolveBenchIdCollision(deriveInput, [withGetter(otherRecord, 'benchId', otherRecord.benchId, read)], 2)
  ));
  expectRejectNoRead('resolveBenchIdCollision single existing accessor', (read) => (
    benchIdentityExports.resolveBenchIdCollision(deriveInput, withGetter(otherRecord, 'benchId', otherRecord.benchId, read), 2)
  ));
  expectRejectNoRead('verifyBenchId accessor', (read) => (
    benchContractExports.verifyBenchId(withGetter(record, 'benchId', record.benchId, read))
  ));
  expectRejectNoRead('validateBinding record accessor', (read) => (
    benchContractExports.validateBinding(withGetter(binding, 'stableDeviceId', stableId, read), evidence)
  ));
  expectRejectNoRead('validateBinding evidence index accessor', (read) => (
    benchContractExports.validateBinding(binding, withIndexGetter([evidence], 0, evidence, read))
  ));
  expectRejectNoRead('validateBenchRecord accessor', (read) => (
    benchContractExports.validateBenchRecord(withGetter(record, 'benchId', record.benchId, read), [evidence])
  ));
  expectRejectNoRead('validateBindings accessor', (read) => (
    benchContractExports.validateBindings([withGetter(binding, 'stableDeviceId', stableId, read)], [evidence])
  ));
  expectRejectNoRead('createStableDeviceId accessor', (read) => (
    benchIdentityExports.createStableDeviceId(withGetter({ role: 'serial', hostEvidence: evidence }, 'role', 'serial', read))
  ));
  const clue = { hostEvidence: evidence, vendorId: '303A', productId: '1001' };
  expectRejectNoRead('equivalenceKeys clue accessor', (read) => (
    benchIdentityExports.equivalenceKeys([withGetter(clue, 'vendorId', '303A', read)], {})
  ));
  expectRejectNoRead('canonicalOwnershipKey clue accessor', (read) => (
    benchIdentityExports.canonicalOwnershipKey([withGetter(clue, 'vendorId', '303A', read)], {})
  ));
  const side = { stableDeviceId: stableId, vidPid: '303A:1001', instanceToken: 'ACCESSOR-INST-1' };
  expectRejectNoRead('identityEvidenceVerdict accessor', (read) => (
    benchIdentityExports.identityEvidenceVerdict(withGetter(side, 'stableDeviceId', stableId, read), side)
  ));
  const issuerHostile = expectRejectNoRead('host issuer createHostEvidence accessor', (read) => (
    hostIssuerExports.createHostEvidence(withGetter({
      role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ACCESSOR-SERIAL-1',
    }, 'serial', 'ACCESSOR-SERIAL-1', read))
  ));
  assert.equal(hostEvidenceExports.isHostEvidence(issuerHostile), false);
  const contractHostile = expectRejectNoRead('contract createHostEvidence accessor', (read) => (
    benchContractExports.createHostEvidence(withGetter({
      role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ACCESSOR-SERIAL-1',
    }, 'serial', 'ACCESSOR-SERIAL-1', read))
  ));
  assert.equal(hostEvidenceExports.isHostEvidence(contractHostile), false);

  // 3) options 参数改用安全描述符快照：getter 返回合法配置也绝不执行。
  const poisonedOptions = (onRead) => {
    const options = {};
    Object.defineProperty(options, 'accessors', { enumerable: true, configurable: true, get() { onRead(); return 'allow'; } });
    Object.defineProperty(options, 'maxLength', { enumerable: true, configurable: true, get() { onRead(); return 4096; } });
    Object.defineProperty(options, 'maxDepth', { enumerable: true, configurable: true, get() { onRead(); return 8; } });
    return options;
  };
  {
    let inputReads = 0;
    let optionReads = 0;
    const result = benchContractExports.snapshotRecordData(
      withGetter({ a: 1 }, 'a', 1, () => { inputReads += 1; }),
      poisonedOptions(() => { optionReads += 1; }),
    );
    assert.deepEqual({ inputReads, optionReads }, { inputReads: 0, optionReads: 0 });
    assert.equal(result.ok, false);
  }
  {
    let inputReads = 0;
    let optionReads = 0;
    const result = benchContractExports.snapshotArrayData(
      withIndexGetter(['a'], 0, 'a', () => { inputReads += 1; }),
      poisonedOptions(() => { optionReads += 1; }),
    );
    assert.deepEqual({ inputReads, optionReads }, { inputReads: 0, optionReads: 0 });
    assert.equal(result.ok, false);
  }
  {
    let recordReads = 0;
    let optionReads = 0;
    const result = benchContractExports.snapshotRecordList(
      [withGetter({}, 'a', 1, () => { recordReads += 1; })],
      poisonedOptions(() => { optionReads += 1; }),
    );
    assert.deepEqual({ recordReads, optionReads }, { recordReads: 0, optionReads: 0 });
    assert.equal(result.ok, false);
  }
  {
    let optionReads = 0;
    const result = benchContractExports.snapshotRecordData({ a: 1 }, poisonedOptions(() => { optionReads += 1; }));
    assert.equal(optionReads, 0);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, { a: 1 });
  }
  {
    let getTrapHits = 0;
    const proxyOptions = new Proxy({}, { get() { getTrapHits += 1; throw new Error('options-get-trap'); } });
    let result;
    assert.doesNotThrow(() => { result = benchContractExports.snapshotRecordData({ a: 2 }, proxyOptions); });
    assert.equal(getTrapHits, 0);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, { a: 2 });
  }
  {
    let optionReads = 0;
    const result = benchIdentityExports.equivalenceKeys(
      [clue],
      withGetter({}, 'executionHostRef', 'bench-ssh-a', () => { optionReads += 1; }),
    );
    assert.equal(optionReads, 0);
    assert.equal(result.ok, false);
  }
  {
    let optionReads = 0;
    const result = benchIdentityExports.canonicalOwnershipKey(
      [clue],
      withGetter({}, 'executionHostRef', 'bench-ssh-a', () => { optionReads += 1; }),
    );
    assert.equal(optionReads, 0);
    assert.equal(result.ok, false);
  }
  {
    let optionReads = 0;
    let candidateReads = 0;
    const result = benchContractExports.checkBenchIdCollision(
      [otherRecord],
      withGetter(record, 'benchId', record.benchId, () => { candidateReads += 1; }),
      withGetter({}, 'executionHostRef', 'bench-ssh-a', () => { optionReads += 1; }),
    );
    assert.deepEqual({ candidateReads, optionReads }, { candidateReads: 0, optionReads: 0 });
    assert.equal(result.ok, false);
  }
  {
    let optionReads = 0;
    const result = benchContractExports.deriveBenchIdFromRecordFields(
      record,
      withGetter({}, 'allowProfileMismatch', true, () => { optionReads += 1; }),
    );
    assert.equal(optionReads, 0);
    assert.equal(result.ok, false);
  }
  {
    let optionReads = 0;
    const result = benchIdentityExports.createStableDeviceIdFromHostEvidence(
      'serial',
      evidence,
      withGetter({}, 'role', 'serial', () => { optionReads += 1; }),
    );
    assert.equal(optionReads, 0);
    assert.equal(result.ok, false);
  }
  {
    let optionReads = 0;
    const result = benchIdentityExports.createStableDeviceIdFromHostEvidence(
      evidence,
      withGetter({}, 'role', 'serial', () => { optionReads += 1; }),
    );
    assert.equal(optionReads, 0);
    assert.equal(result.ok, false);
  }

  // 4) 显式 allow/skip 语义保持兼容：默认是 reject，显式选项才按选项处理。
  {
    let reads = 0;
    const allowed = benchContractExports.snapshotRecordData(
      withGetter({}, 'a', 1, () => { reads += 1; }),
      { accessors: 'allow' },
    );
    assert.equal(allowed.ok, true);
    assert.equal(allowed.value.a, 1);
    assert.equal(reads, 1);
    let skipReads = 0;
    const skipped = benchContractExports.snapshotRecordData(
      withGetter({ a: 2 }, 'a', 1, () => { skipReads += 1; }),
      { accessors: 'skip' },
    );
    assert.equal(skipped.ok, true);
    assert.deepEqual(skipped.value, {});
    assert.equal(skipReads, 0);
    let defaultReads = 0;
    const rejected = benchContractExports.snapshotRecordData(withGetter({}, 'a', 1, () => { defaultReads += 1; }));
    assert.equal(rejected.ok, false);
    assert.equal(defaultReads, 0);
  }
});

test('C 方案全导出敌意 fuzz：四个模块全部导出绑定与函数对象零原生异常且绝不 fail-open', () => {
  const c = benchContractExports;
  const i = benchIdentityExports;
  const fuzzMac = 'AA:BB:CC:DD:EE:01';
  const evidence = hostIssuerExports.createHostEvidence({
    role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'FUZZ-SERIAL-1',
    vendorId: '303A', productId: '1001', instanceToken: 'FUZZ-INST-1',
  });
  const stableId = i.createStableDeviceId({ role: 'serial', hostEvidence: evidence }).stableDeviceId;
  const binding = { role: 'serial', stableDeviceId: stableId, identitySource: 'usb-descriptor-serial' };
  const deriveInput = {
    projectKey: 'project-alpha', profileRef: 'esp32s3', targetId: `esp32s3:${fuzzMac}`, roles: ['serial'], verified: true,
  };
  const derived = c.deriveBenchId(deriveInput);
  const record = {
    benchId: derived.benchId, projectKey: 'project-alpha', targetId: `esp32s3:${fuzzMac}`,
    alias: 'fuzz-bench', profileRef: 'esp32s3', bindings: [{ role: 'serial' }], bindingRevision: 0,
  };
  const otherDerived = c.deriveBenchId({ ...deriveInput, projectKey: 'project-beta' });
  const otherRecord = { ...record, projectKey: 'project-beta', benchId: otherDerived.benchId };
  const clue = { hostEvidence: evidence, vendorId: '303A', productId: '1001' };
  const rttInput = {
    probeProtocolSupportsRtt: true, debugSessionActive: true, targetVerified: true, controlBlockFound: true,
    debugSessionRef: 'debug-session-1', targetRef: `esp32s3:${fuzzMac}`,
  };
  const sshInput = {
    configured: true, trustedDiscovery: true, reachable: true, hostKeyVerified: true, authReady: true,
    hostRef: 'bench-ssh', hostKeyFingerprint: `SHA256:${'A'.repeat(42)}M`, credentialRef: 'credref:v1:abcdefgh',
  };
  const eqResult = i.equivalenceKeys([clue]);
  const sideA = { stableDeviceId: stableId, vidPid: '303A:1001', instanceToken: 'FUZZ-INST-1' };

  const okFalse = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && v.ok === false;
  const closedFail = (v) => okFalse(v) && BENCH_CONFLICT_CODES.includes(v.code);
  const isPlainDataRecord = (v) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    try {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return false;
      for (const key of Object.getOwnPropertyNames(v)) {
        const d = Object.getOwnPropertyDescriptor(v, key);
        if (!d || !('value' in d)) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  const isCleanArray = (v) => {
    try {
      if (!Array.isArray(v)) return false;
      const length = Object.getOwnPropertyDescriptor(v, 'length')?.value;
      if (!Number.isInteger(length) || length > 1024) return false;
      for (const key of Object.getOwnPropertyNames(v)) {
        if (key === 'length') continue;
        const num = Number(key);
        if (!(Number.isInteger(num) && num >= 0 && num < length && String(num) === key)) return false;
        const d = Object.getOwnPropertyDescriptor(v, key);
        if (!d || !('value' in d)) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  const isDeepPlainData = (v, seen = new Set(), depth = 0) => {
    if (v === null || typeof v !== 'object') return true;
    if (depth > 4 || seen.has(v)) return false;
    try {
      if (!isPlainDataRecord(v) && !isCleanArray(v)) return false;
      seen.add(v);
      for (const key of Object.getOwnPropertyNames(v)) {
        if (key === 'length') continue;
        const d = Object.getOwnPropertyDescriptor(v, key);
        if (d && 'value' in d && !isDeepPlainData(d.value, seen, depth + 1)) return false;
      }
      seen.delete(v);
      return true;
    } catch {
      return false;
    }
  };
  // 读取 descriptor.value（不触发 getter），确认所有自举 boolean 字段都是布尔原值且没有被 Proxy get trap 篡改。
  const isCleanPlainObjectWithExpectedValues = (v) => {
    if (!isPlainDataRecord(v)) return false;
    // Proxy get trap 可能把值改掉，因此再比对一次 Reflect.get 与 descriptor.value 是否一致且不抛错
    try {
      for (const key of Object.getOwnPropertyNames(v)) {
        const d = Object.getOwnPropertyDescriptor(v, key);
        if (!d || !('value' in d)) return false;
        if (Reflect.get(v, key) !== d.value) return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  const readPlainFieldsSafely = (input, keys, predicate) => {
    try {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) return false;
      const rec = {};
      for (const key of keys) {
        let descriptor;
        try { descriptor = Object.getOwnPropertyDescriptor(input, key); } catch { return false; }
        if (!descriptor) { rec[key] = undefined; continue; }
        let value;
        if ('value' in descriptor) value = descriptor.value;
        else { try { value = Reflect.get(input, key, input); } catch { return false; } }
        rec[key] = value;
      }
      return predicate(rec) === true;
    } catch { return false; }
  };
  const deriveCardAllFieldsReadable = (input, keys, predicate) => {
    try {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) return false;
      const rec = {};
      for (const key of keys) {
        let descriptor;
        try {
          descriptor = Object.getOwnPropertyDescriptor(input, key);
        } catch {
          return false;
        }
        let value = descriptor && 'value' in descriptor ? descriptor.value : undefined;
        if (descriptor && !('value' in descriptor)) {
          try { value = Reflect.get(input, key, input); } catch { return false; }
        }
        rec[key] = value;
      }
      return predicate(rec) === true;
    } catch {
      return false;
    }
  };

  const validTargetOk = (v) => v !== null && typeof v === 'object' && v.ok === true
    && v.profileRef === 'esp32s3' && v.targetId === `esp32s3:${fuzzMac}`;
  const validBenchOk = (v) => v !== null && typeof v === 'object' && v.ok === true
    && typeof v.benchId === 'string' && BENCH_ID_PATTERN.test(v.benchId);

  // 每个条目对应一个 exported 函数名；映射表 keys 与四模块 exported 函数集合强一致。
  const FUZZ_CASES = {
    benchAliasProblem: {
      baseArgs: ['fuzz-bench'],
      isSafeResult: (v, a) => v === 'alias-invalid' || (v === null && typeof a[0] === 'string'
        && a[0].trim().length > 0 && a[0] === a[0].trim() && a[0].length <= 128
        && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(a[0])),
    },
    benchFailure: { baseArgs: [BENCH_ERROR_CODES.INVALID_BINDING, 'fuzz', { a: 1 }], isSafeResult: closedFail },
    benchProjectKeyFailure: {
      baseArgs: ['project-alpha'],
      isSafeResult: (v, a) => v === null ? (typeof a[0] === 'string' && /^[a-z0-9-]+$/iu.test(a[0])) : closedFail(v),
    },
    bindableRoleProblem: {
      baseArgs: ['serial'],
      isSafeResult: (v, a) => v === null ? (typeof a[0] === 'string' && BINDABLE_CHANNEL_ROLES.includes(a[0])) : closedFail(v),
    },
    candidateAmbiguityVerdict: {
      baseArgs: [['fuzz-candidate-a', 'fuzz-candidate-b']],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && v.ambiguous === false),
    },
    canonicalBenchIdFromParts: {
      baseArgs: [{ projectKey: 'project-alpha', targetId: `esp32s3:${fuzzMac}`, profileRef: 'esp32s3', roles: ['serial'], saltResult: { isZero: true, canonical: 0 } }],
      isSafeResult: (v) => okFalse(v) || (v && typeof v.benchId === 'string' && Array.isArray(JSON.parse(v.fingerprint)) && JSON.parse(v.fingerprint).length === 6),
    },
    canonicalIdentityForKind: {
      baseArgs: ['usb-serial', { serial: 'ABC-1' }],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && typeof v.canonical === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(v.canonical)),
    },
    canonicalOwnershipKey: {
      baseArgs: [[clue], {}],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && typeof v.ownershipKey === 'string' && v.ownershipKey.startsWith('bench-owner-v1:') && Array.isArray(v.keys) && v.keys.length > 0),
    },
    channelCardProblem: {
      baseArgs: [c.deriveRttChannel(rttInput)],
      isSafeResult: (v) => v === null || closedFail(v),
    },
    checkBenchIdCollision: {
      baseArgs: [[otherRecord], record],
      isSafeResult: (v, a) => closedFail(v) || (v?.ok === true
        && isPlainDataRecord(a[1]) && isDeepPlainData(a[1])
        && Object.getOwnPropertyDescriptor(a[1], 'benchId')?.value === record.benchId
        && (a[0] === undefined || a[0] === null || isCleanArray(a[0]))),
    },
    checkDuplicateTarget: {
      baseArgs: [[record], { ...record, benchId: otherDerived.benchId, projectKey: 'project-beta' }],
      isSafeResult: (v, a) => closedFail(v) || (v?.ok === true && readPlainFieldsSafely(a[1], ['projectKey', 'targetId', 'benchId'], (r) => !(r.projectKey === 'project-alpha' && r.targetId === record.targetId && r.benchId !== record.benchId))),
    },
    compareExpectedRevision: {
      baseArgs: [0, 0],
      isSafeResult: (v) => closedFail(v),
    },
    compareOptionalRevision: {
      baseArgs: [0, 0],
      isSafeResult: (v, a) => closedFail(v) || (v?.ok === true && a[1] === 0 && (a[0] === 0 || a[0] === null || a[0] === undefined)),
    },
    createHostEvidence: {
      baseArgs: [{ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'COM3' }],
      isSafeResult: (v) => okFalse(v),
    },
    createStableDeviceId: {
      baseArgs: [{ role: 'serial', hostEvidence: evidence }],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && typeof v.stableDeviceId === 'string' && v.stableDeviceId.startsWith('bench-v1:')),
    },
    createStableDeviceIdFromHostEvidence: {
      baseArgs: ['serial', evidence, {}],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && v.role === 'serial' && typeof v.stableDeviceId === 'string'),
    },
    credentialRefProblem: {
      baseArgs: ['credref:v1:abcdefgh'],
      isSafeResult: (v) => v === null || v === 'credential-ref-invalid' || v === 'credential-ref-required',
    },
    deriveBenchId: { baseArgs: [deriveInput], isSafeResult: (v) => closedFail(v) || validBenchOk(v) },
    deriveBenchIdFromRecordFields: {
      baseArgs: [record, {}],
      isSafeResult: (v) => closedFail(v) || validBenchOk(v),
    },
    deriveBenchIdWithSalt: {
      baseArgs: [deriveInput, 1],
      isSafeResult: (v) => closedFail(v) || validBenchOk(v),
    },
    deriveRttChannel: {
      baseArgs: [rttInput],
      isSafeResult: (v, a) => {
        if (v === null || typeof v !== 'object' || c.channelCardProblem(v) !== null) return false;
        if (v.available === false && v.status !== 'online' && v.liveState !== 'verified-online') return true;
        return deriveCardAllFieldsReadable(a[0], [
          'probeProtocolSupportsRtt', 'debugSessionActive', 'targetVerified', 'controlBlockFound',
          'debugSessionRef', 'targetRef', 'targetReset', 'controlBlockConflict', 'debugSessionConflict',
        ], (rec) => rec.probeProtocolSupportsRtt === true && rec.debugSessionActive === true
          && rec.targetVerified === true && rec.controlBlockFound === true
          && !rec.targetReset && !rec.controlBlockConflict && !rec.debugSessionConflict
          && typeof rec.debugSessionRef === 'string' && rec.debugSessionRef.trim() !== ''
          && typeof rec.targetRef === 'string' && rec.targetRef.trim() !== '');
      },
    },
    deriveSshStatus: {
      baseArgs: [sshInput],
      isSafeResult: (v, a) => {
        if (v === null || typeof v !== 'object' || c.channelCardProblem(v) !== null) return false;
        if (v.available === false && v.controllable === false) return true;
        return deriveCardAllFieldsReadable(a[0], [
          'configured', 'trustedDiscovery', 'reachable', 'hostKeyVerified', 'authReady', 'sessionOccupied',
          'hostRef', 'hostKeyFingerprint', 'fingerprint', 'credentialRef', 'stableDeviceId', 'occupiedReason',
        ], (rec) => rec.configured === true && rec.trustedDiscovery === true && rec.reachable === true
          && rec.hostKeyVerified === true && rec.authReady === true && !rec.sessionOccupied
          && typeof rec.hostRef === 'string' && typeof rec.credentialRef === 'string');
      },
    },
    deviceUseVerdict: {
      baseArgs: [{ occupant: 'session-1', requester: 'session-2' }],
      isSafeResult: (v, a) => closedFail(v) || (v?.ok === true && (a[0] === undefined || (isCleanPlainObjectWithExpectedValues(a[0]) && (a[0].occupant == null || a[0].occupant === a[0].requester)))),
    },
    equivalenceKeys: {
      baseArgs: [[clue], {}],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && typeof v.ownershipKey === 'string' && v.ownershipKey.startsWith('bench-owner-v1:') && Array.isArray(v.keys) && v.keys.length > 0),
    },
    forbiddenSecretFailure: {
      baseArgs: [{ role: 'serial' }, 'binding'],
      isSafeResult: (v) => v === null || closedFail(v),
    },
    hasRequiredConflictCodes: { baseArgs: [], isSafeResult: (v) => typeof v === 'boolean' },
    identityEvidenceVerdict: {
      baseArgs: [sideA, sideA],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && v.contextVerified === true),
    },
    identitySourceFailure: {
      baseArgs: ['usb-serial', 'usb-descriptor-serial'],
      isSafeResult: (v) => v === null || closedFail(v),
    },
    isCandidateOnlyIdentitySource: {
      baseArgs: ['mdns-discovery'],
      isSafeResult: (v, a) => typeof v === 'boolean' && (v === false || (typeof a[0] === 'string' && CANDIDATE_ONLY_IDENTITY_SOURCES.includes(a[0]))),
    },
    isForbiddenIdentitySource: {
      baseArgs: ['path'],
      isSafeResult: (v, a) => typeof v === 'boolean' && (v === false || (typeof a[0] === 'string' && FORBIDDEN_IDENTITY_SOURCES.includes(a[0]))),
    },
    isHostEvidence: { baseArgs: [{ ok: true }], isSafeResult: (v) => v === false },
    isLocatorOrPathLike: {
      baseArgs: ['COM3'],
      isSafeResult: (v, a) => typeof v === 'boolean' && (v === true || (typeof a[0] === 'string' && a[0].length > 0 && a[0].trim() === a[0] && !/[\\/]|COM\d/i.test(a[0]))),
    },
    isTrustedIdentitySource: {
      baseArgs: ['usb-descriptor-serial'],
      isSafeResult: (v, a) => typeof v === 'boolean' && (v === false || (typeof a[0] === 'string' && TRUSTED_IDENTITY_SOURCES.includes(a[0]))),
    },
    nextRevision: {
      baseArgs: [0],
      isSafeResult: (v, a) => closedFail(v) || (v?.ok === true && Number.isSafeInteger(a[0]) && a[0] >= 0 && a[0] < Number.MAX_SAFE_INTEGER && v.revision === a[0] + 1),
    },
    normalizeChipUid24: {
      baseArgs: ['0123456789abcdef01234567'],
      isSafeResult: (v) => v === null || (typeof v === 'string' && /^[0-9a-f]{24}$/u.test(v)),
    },
    normalizeCollisionSalt: {
      baseArgs: [2],
      isSafeResult: (v) => v !== null && typeof v === 'object' && (v.ok === false || v.ok === true),
    },
    normalizeContainerId: {
      baseArgs: ['123e4567-e89b-12d3-a456-426614174000'],
      isSafeResult: (v) => v === null || (typeof v === 'string' && /^[0-9A-F-]{36}$/u.test(v)),
    },
    normalizeEnumerationToken: {
      baseArgs: ['TOKEN-1'],
      isSafeResult: (v) => v === null || (typeof v === 'string' && v.length > 0 && v.length <= 256),
    },
    normalizeHostInstanceContext: {
      baseArgs: [{ containerId: '123e4567-e89b-12d3-a456-426614174000' }],
      isSafeResult: (v, a) => closedFail(v) || (v?.ok === true && readPlainFieldsSafely(a[0], ['containerId', 'container', 'instanceToken', 'instanceId', 'enumerationInstance', 'enumerationToken', 'enumerationInstanceToken', 'pnpInstance', 'pnpInstanceId'], (r) => Object.values(r).some((x) => x !== undefined && x !== null))),
    },
    normalizeMacAddress: {
      baseArgs: [fuzzMac],
      isSafeResult: (v) => v === null || (typeof v === 'string' && /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/u.test(v)),
    },
    normalizePnpInstance: {
      baseArgs: ['USB\\VID_303A&PID_1001\\SERIAL123'],
      isSafeResult: (v) => v === null || (typeof v === 'string' && v.length <= 512),
    },
    normalizeSshFingerprintToken: {
      baseArgs: [`SHA256:${'A'.repeat(42)}M`],
      isSafeResult: (v) => v === null || (typeof v === 'string' && v.startsWith('sha256-') && v.length === 50),
    },
    normalizeTargetId: { baseArgs: [`esp32s3:${fuzzMac}`], isSafeResult: (v) => closedFail(v) || validTargetOk(v) },
    normalizeVidPidPair: {
      baseArgs: ['303A', '1001'],
      isSafeResult: (v) => v !== null && typeof v === 'object' && (v.ok === false
        || (v.ok === true && (v.vidPid === null || (typeof v.vidPid === 'string' && /^[0-9A-F]{4}:[0-9A-F]{4}$/u.test(v.vidPid))))),
    },
    ownershipConflictVerdict: {
      baseArgs: [{ existing: [clue], candidate: [clue], existingProjectKey: 'project-alpha', candidateProjectKey: 'project-beta' }],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && (v.overlap === true || v.overlap === false)),
    },
    parseStableDeviceId: { baseArgs: [stableId], isSafeResult: (v) => closedFail(v) },
    readHostEvidence: { baseArgs: [{ ok: true }], isSafeResult: (v) => v === null },
    registerHostEvidenceSnapshot: { baseArgs: [{ ok: true }, { ok: true }], isSafeResult: (v) => v === false },
    resolveBenchIdCollision: {
      baseArgs: [deriveInput, [otherRecord], 4],
      isSafeResult: (v) => closedFail(v) || validBenchOk(v),
    },
    resolveTargetId: {
      baseArgs: [{ targetId: `esp32s3:${fuzzMac}`, verified: true }],
      isSafeResult: (v) => closedFail(v) || validTargetOk(v),
    },
    resolveTargetProfile: {
      baseArgs: ['esp32s3'],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && TARGET_PROFILES.includes(v.profileRef)),
    },
    safeArrayLength: {
      baseArgs: [['a', 'b']],
      isSafeResult: (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 4096),
    },
    sha256Hex: {
      baseArgs: ['abc'],
      isSafeResult: (v) => (typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v)) || closedFail(v),
    },
    snapshotArrayData: {
      baseArgs: [['a']],
      isSafeResult: (v) => v !== null && typeof v === 'object' && ((v.ok === true && Array.isArray(v.value)) || v.ok === false),
    },
    snapshotRecordData: {
      baseArgs: [{ a: 1 }],
      isSafeResult: (v) => v !== null && typeof v === 'object' && (v.ok === true || v.ok === false),
    },
    snapshotRecordList: {
      baseArgs: [[record]],
      isSafeResult: (v) => v !== null && typeof v === 'object' && ((v.ok === true && Array.isArray(v.list)) || v.ok === false),
    },
    snapshotTopFields: {
      baseArgs: [{ a: 1 }],
      isSafeResult: (v) => v !== null && typeof v === 'object' && (v.ok === false || (v.ok === true && isPlainDataRecord(v.value))),
    },
    stableCanonicalProblem: {
      baseArgs: ['usb-serial', 'ABC-1'],
      isSafeResult: (v, a) => v === null
        ? (a[0] === 'usb-serial' && typeof a[1] === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(a[1]))
        : typeof v === 'string',
    },
    targetProfileFailure: {
      baseArgs: ['esp32s3'],
      isSafeResult: (v, a) => v === null ? (a[0] === 'esp32s3' || a[0] === 'stm32u5a5') : closedFail(v),
    },
    validateBenchRecord: { baseArgs: [record, [evidence]], isSafeResult: (v) => closedFail(v) },
    validatePersistedBenchRecord: { baseArgs: [record], isSafeResult: (v) => closedFail(v) },
    validateBinding: { baseArgs: [binding, evidence], isSafeResult: (v) => closedFail(v) || (v?.ok === true && v.binding?.role === 'serial') },
    validateBindings: {
      baseArgs: [[binding], [evidence]],
      isSafeResult: (v) => closedFail(v) || (v?.ok === true && Array.isArray(v.bindings)),
    },
    verifyBenchId: { baseArgs: [record], isSafeResult: (v) => closedFail(v) || (v?.ok === true && v.benchId === record.benchId) },
  };

  const MODULE_BINDINGS = [
    ['bench-contract.js', benchContractExports],
    ['bench-identity.js', benchIdentityExports],
    ['bench-host-evidence.js', hostEvidenceExports],
    ['bench-host-issuer.js', hostIssuerExports],
  ];
  // 四个模块全部函数导出绑定（模块限定名，78 个）与非函数导出绑定（66 个）精确名单。
  // 任何新增同名再导出、新增/删除导出都会立即打破这里的强相等断言。
  const EXPECTED_FUNCTION_BINDINGS = [
    'bench-contract.js:benchAliasProblem',
    'bench-contract.js:benchFailure',
    'bench-contract.js:benchProjectKeyFailure',
    'bench-contract.js:bindableRoleProblem',
    'bench-contract.js:candidateAmbiguityVerdict',
    'bench-contract.js:canonicalBenchIdFromParts',
    'bench-contract.js:canonicalIdentityForKind',
    'bench-contract.js:channelCardProblem',
    'bench-contract.js:checkBenchIdCollision',
    'bench-contract.js:checkDuplicateTarget',
    'bench-contract.js:compareExpectedRevision',
    'bench-contract.js:compareOptionalRevision',
    'bench-contract.js:createHostEvidence',
    'bench-contract.js:credentialRefProblem',
    'bench-contract.js:deriveBenchId',
    'bench-contract.js:deriveBenchIdFromRecordFields',
    'bench-contract.js:deriveBenchIdWithSalt',
    'bench-contract.js:deriveRttChannel',
    'bench-contract.js:deriveSshStatus',
    'bench-contract.js:deviceUseVerdict',
    'bench-contract.js:forbiddenSecretFailure',
    'bench-contract.js:hasRequiredConflictCodes',
    'bench-contract.js:identitySourceFailure',
    'bench-contract.js:isCandidateOnlyIdentitySource',
    'bench-contract.js:isForbiddenIdentitySource',
    'bench-contract.js:isHostEvidence',
    'bench-contract.js:isLocatorOrPathLike',
    'bench-contract.js:isTrustedIdentitySource',
    'bench-contract.js:nextRevision',
    'bench-contract.js:normalizeChipUid24',
    'bench-contract.js:normalizeCollisionSalt',
    'bench-contract.js:normalizeContainerId',
    'bench-contract.js:normalizeEnumerationToken',
    'bench-contract.js:normalizeHostInstanceContext',
    'bench-contract.js:normalizeMacAddress',
    'bench-contract.js:normalizePnpInstance',
    'bench-contract.js:normalizeSshFingerprintToken',
    'bench-contract.js:normalizeTargetId',
    'bench-contract.js:normalizeVidPidPair',
    'bench-contract.js:parseStableDeviceId',
    'bench-contract.js:readHostEvidence',
    'bench-contract.js:resolveBenchIdCollision',
    'bench-contract.js:resolveTargetId',
    'bench-contract.js:safeArrayLength',
    'bench-contract.js:sha256Hex',
    'bench-contract.js:snapshotArrayData',
    'bench-contract.js:snapshotRecordData',
    'bench-contract.js:snapshotRecordList',
    'bench-contract.js:snapshotTopFields',
    'bench-contract.js:stableCanonicalProblem',
    'bench-contract.js:targetProfileFailure',
    'bench-contract.js:validateBenchRecord',
    'bench-contract.js:validateBinding',
    'bench-contract.js:validateBindings',
    'bench-contract.js:validatePersistedBenchRecord',
    'bench-contract.js:verifyBenchId',
    'bench-host-evidence.js:isHostEvidence',
    'bench-host-evidence.js:readHostEvidence',
    'bench-host-evidence.js:registerHostEvidenceSnapshot',
    'bench-host-issuer.js:createHostEvidence',
    'bench-identity.js:canonicalOwnershipKey',
    'bench-identity.js:checkBenchIdCollision',
    'bench-identity.js:compareExpectedRevision',
    'bench-identity.js:compareOptionalRevision',
    'bench-identity.js:createStableDeviceId',
    'bench-identity.js:createStableDeviceIdFromHostEvidence',
    'bench-identity.js:deriveBenchId',
    'bench-identity.js:deriveBenchIdWithSalt',
    'bench-identity.js:equivalenceKeys',
    'bench-identity.js:identityEvidenceVerdict',
    'bench-identity.js:isHostEvidence',
    'bench-identity.js:nextRevision',
    'bench-identity.js:ownershipConflictVerdict',
    'bench-identity.js:resolveBenchIdCollision',
    'bench-identity.js:resolveTargetId',
    'bench-identity.js:resolveTargetProfile',
    'bench-identity.js:sha256Hex',
    'bench-identity.js:verifyBenchId',
  ];
  const EXPECTED_NON_FUNCTION_BINDINGS = [
    'bench-contract.js:BENCH_CONFLICT_CODES',
    'bench-contract.js:BENCH_CONTRACT_VERSION',
    'bench-contract.js:BENCH_ERROR_CODES',
    'bench-contract.js:BENCH_ID_DOMAIN',
    'bench-contract.js:BENCH_ID_FIELDS',
    'bench-contract.js:BENCH_ID_HEX_LENGTH',
    'bench-contract.js:BENCH_ID_INPUT_VERSION',
    'bench-contract.js:BENCH_ID_MIN_BITS',
    'bench-contract.js:BENCH_ID_PATTERN',
    'bench-contract.js:BENCH_INTERNAL_TARGET_CONFIRMATION_FIELDS',
    'bench-contract.js:BENCH_RECORD_FIELDS',
    'bench-contract.js:BENCH_RECORD_OPTIONAL_FIELDS',
    'bench-contract.js:BENCH_SNAPSHOT_MAX_LENGTH',
    'bench-contract.js:BENCH_STATE_VERSION',
    'bench-contract.js:BINDABLE_CHANNEL_ROLES',
    'bench-contract.js:BINDING_FIELDS',
    'bench-contract.js:BINDING_REQUIRED_FIELDS',
    'bench-contract.js:CANDIDATE_ONLY_IDENTITY_SOURCES',
    'bench-contract.js:CHANNEL_ACTION_ALLOWLIST',
    'bench-contract.js:CHANNEL_CAPABILITY_ALLOWLIST',
    'bench-contract.js:CHANNEL_CARD_FIELDS',
    'bench-contract.js:CHANNEL_CARD_OPTIONAL_BOOLEANS',
    'bench-contract.js:CHANNEL_CARD_OPTIONAL_FIELDS',
    'bench-contract.js:CHANNEL_CARD_STATUSES',
    'bench-contract.js:CHANNEL_KEYS',
    'bench-contract.js:CHANNEL_LIVE_STATES',
    'bench-contract.js:CHIP_UID24_CANONICAL_PATTERN',
    'bench-contract.js:COLLISION_SALT_HEX_PATTERN',
    'bench-contract.js:CONTAINER_ID_PATTERN',
    'bench-contract.js:CREDENTIAL_REF_PATTERN',
    'bench-contract.js:DISCOVERY_STATUSES',
    'bench-contract.js:DISCOVERY_STATUS_TRUST',
    'bench-contract.js:DISCOVERY_STATUS_VALUES',
    'bench-contract.js:FINGERPRINT_INPUT_PATTERN',
    'bench-contract.js:FORBIDDEN_IDENTITY_SOURCES',
    'bench-contract.js:FORBIDDEN_SECRET_FIELDS',
    'bench-contract.js:HOST_ISSUER_REQUIRED_CODE',
    'bench-contract.js:HOST_REF_PATTERN',
    'bench-contract.js:IDENTITY_SOURCE',
    'bench-contract.js:IDENTITY_STATUSES',
    'bench-contract.js:INVENTORY_MODEL',
    'bench-contract.js:KIND_ALLOWED_IDENTITY_SOURCES',
    'bench-contract.js:NON_BINDABLE_CHANNEL_ROLES',
    'bench-contract.js:OPAQUE_REF_PATTERN',
    'bench-contract.js:PNP_SERIAL_CANONICAL_PATTERN',
    'bench-contract.js:REQUIRED_CONFLICT_CODES',
    'bench-contract.js:ROLE_ALLOWED_STABLE_ID_KINDS',
    'bench-contract.js:SSH_HOST_CANONICAL_PATTERN',
    'bench-contract.js:STABLE_DEVICE_ID_PATTERN',
    'bench-contract.js:STABLE_DEVICE_ID_PREFIX',
    'bench-contract.js:STABLE_ID_CASE_RULES',
    'bench-contract.js:STABLE_ID_KINDS',
    'bench-contract.js:STABLE_ID_ROLES',
    'bench-contract.js:TARGET_ID_PATTERN',
    'bench-contract.js:TARGET_PROFILES',
    'bench-contract.js:TARGET_PROFILE_FORMATS',
    'bench-contract.js:TRUSTED_IDENTITY_SOURCES',
    'bench-contract.js:UNSUPPORTED_TARGET_PROFILES',
    'bench-contract.js:USB_MAC_CANONICAL_PATTERN',
    'bench-contract.js:USB_SERIAL_CANONICAL_PATTERN',
    'bench-identity.js:EQUIVALENCE_ALIAS_TYPES',
    'bench-identity.js:EQUIVALENCE_KEY_PREFIX',
    'bench-identity.js:OWNERSHIP_KEY_DOMAIN',
    'bench-identity.js:OWNERSHIP_KEY_HEX_LENGTH',
    'bench-identity.js:OWNERSHIP_KEY_PREFIX',
    'bench-identity.js:REMOTE_SCOPE_DOMAIN',
  ];
  const collectedFunctionBindings = [];
  const collectedNonFunctionBindings = [];
  const actualFunctionObjects = new Set();
  for (const [file, mod] of MODULE_BINDINGS) {
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === 'function') {
        collectedFunctionBindings.push(`${file}:${name}`);
        actualFunctionObjects.add(value);
      } else {
        collectedNonFunctionBindings.push(`${file}:${name}`);
      }
    }
  }
  assert.equal(new Set(EXPECTED_FUNCTION_BINDINGS).size, 78);
  assert.equal(new Set(EXPECTED_NON_FUNCTION_BINDINGS).size, 66);
  assert.equal(EXPECTED_FUNCTION_BINDINGS.length, 78);
  assert.equal(EXPECTED_NON_FUNCTION_BINDINGS.length, 66);
  assert.deepEqual([...collectedFunctionBindings].sort(), [...EXPECTED_FUNCTION_BINDINGS].sort());
  assert.deepEqual([...collectedNonFunctionBindings].sort(), [...EXPECTED_NON_FUNCTION_BINDINGS].sort());
  const uniqueFunctionNames = new Set([...collectedFunctionBindings].map((entry) => entry.slice(entry.indexOf(':') + 1)));
  assert.equal(uniqueFunctionNames.size, 64);
  assert.equal(actualFunctionObjects.size, 65);
  assert.deepEqual([...uniqueFunctionNames].sort(), [...Object.keys(FUZZ_CASES)].sort());

  // 以稳定的「模块名:导出名」代表键为每个不同函数对象登记恰好一个敌意用例。
  // 同名但函数对象不同的绑定（如 bench-host-issuer.js:createHostEvidence）各自独立覆盖。
  const representativeBindingKey = (name, fn) => {
    for (const [file, mod] of MODULE_BINDINGS) {
      if (typeof mod[name] === 'function' && mod[name] === fn) return `${file}:${name}`;
    }
    return null;
  };
  const ISSUER_CREATE_HOST_EVIDENCE_CASE = {
    baseArgs: [{ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'COM3' }],
    isSafeResult: (v) => okFalse(v) && BENCH_CONFLICT_CODES.includes(v.code),
  };
  const FUZZ_CASES_BY_BINDING = {};
  for (const [file, mod] of MODULE_BINDINGS) {
    for (const [name, fn] of Object.entries(mod)) {
      if (typeof fn !== 'function') continue;
      const qualified = `${file}:${name}`;
      if (representativeBindingKey(name, fn) !== qualified) continue;
      const definition = qualified === 'bench-host-issuer.js:createHostEvidence'
        ? ISSUER_CREATE_HOST_EVIDENCE_CASE
        : FUZZ_CASES[name];
      assert.ok(definition !== undefined, `missing fuzz case for ${qualified}`);
      FUZZ_CASES_BY_BINDING[qualified] = { fn, ...definition };
    }
  }
  const coveredFunctionObjects = new Set(Object.values(FUZZ_CASES_BY_BINDING).map((entry) => entry.fn));
  assert.equal(Object.keys(FUZZ_CASES_BY_BINDING).length, 65);
  assert.equal(coveredFunctionObjects.size, 65);
  assert.equal(coveredFunctionObjects.size, actualFunctionObjects.size);
  for (const fn of actualFunctionObjects) {
    assert.ok(coveredFunctionObjects.has(fn), 'fuzz mapping does not cover every distinct exported function object');
  }
  // 契约要求拒绝访问器（reject）的绑定：非抛错 getter 必须返回既定失败且绝不执行 getter。
  const STRICT_REJECT_ACCESSOR_BINDINGS = new Set([
    'bench-contract.js:candidateAmbiguityVerdict',
    'bench-contract.js:canonicalBenchIdFromParts',
    'bench-contract.js:canonicalIdentityForKind',
    'bench-contract.js:checkBenchIdCollision',
    'bench-contract.js:checkDuplicateTarget',
    'bench-contract.js:createHostEvidence',
    'bench-contract.js:deviceUseVerdict',
    'bench-contract.js:normalizeHostInstanceContext',
    'bench-contract.js:resolveBenchIdCollision',
    'bench-contract.js:resolveTargetId',
    'bench-contract.js:snapshotArrayData',
    'bench-contract.js:snapshotRecordData',
    'bench-contract.js:snapshotRecordList',
    'bench-contract.js:snapshotTopFields',
    'bench-contract.js:validateBenchRecord',
    'bench-contract.js:validateBinding',
    'bench-contract.js:validateBindings',
    'bench-contract.js:validatePersistedBenchRecord',
    'bench-contract.js:verifyBenchId',
    'bench-host-issuer.js:createHostEvidence',
    'bench-identity.js:canonicalOwnershipKey',
    'bench-identity.js:createStableDeviceId',
    'bench-identity.js:equivalenceKeys',
    'bench-identity.js:identityEvidenceVerdict',
  ]);
  for (const key of STRICT_REJECT_ACCESSOR_BINDINGS) {
    assert.ok(key in FUZZ_CASES_BY_BINDING, `strict accessor binding ${key} is not in fuzz mapping`);
  }

  const getter = (base, key) => {
    const obj = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : { field: 'v' }) };
    Object.defineProperty(obj, key, { enumerable: true, configurable: true, get() { throw new Error(`fuzz-getter:${key}`); } });
    return obj;
  };
  const getThrowProxy = (t) => new Proxy(t, { get() { throw new Error('fuzz-proxy-get'); } });
  const ownKeysThrowProxy = (t) => new Proxy(t, { ownKeys() { throw new Error('fuzz-proxy-ownKeys'); } });
  const descThrowProxy = (t) => new Proxy(t, { getOwnPropertyDescriptor() { throw new Error('fuzz-proxy-desc'); } });
  const protoThrowProxy = (t) => new Proxy(t, { getPrototypeOf() { throw new Error('fuzz-proxy-proto'); } });
  const revoked = (t) => { const r = Proxy.revocable(t, {}); r.revoke(); return r.proxy; };
  const lengthThrowArray = (t) => new Proxy(t, {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('fuzz-length');
      return Reflect.get(target, key, receiver);
    },
  });
  const hugeLengthArray = (t) => new Proxy(t, {
    get(target, key, receiver) {
      if (key === 'length') return 1e9;
      return Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'length') return { value: 1e9, writable: true, enumerable: false, configurable: false };
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const indexGetterArray = () => {
    const arr = [];
    Object.defineProperty(arr, '0', { enumerable: true, configurable: true, get() { throw new Error('fuzz-index'); } });
    arr.length = 1;
    return arr;
  };
  const withMethod = (prop, value) => {
    const arr = ['serial'];
    Object.defineProperty(arr, prop, { value, enumerable: false, configurable: true, writable: true });
    return arr;
  };
  const FUZZ_KEYS = [
    'targetId', 'projectKey', 'benchId', 'occupant', 'hostEvidence', 'stableDeviceId', 'candidateId',
    'reason', 'role', 'kind', 'identitySource', 'serial', 'verified', 'profileRef', 'requester',
    'executionHostRef', 'options', 'clues', 'existing', 'candidate', 'mac', 'uid24', 'hostRef', 'containerId',
  ];
  const NESTED_ARRAY_KEYS = ['roles', 'bindings', 'verifiedCapabilities', 'unverifiedCapabilities', 'availableActions', 'preconditions', 'clues'];
  const ARRAY_METHODS = ['some', 'map', 'includes', 'filter'];

  function objectHostiles(rawTemplate, rawArraySeed) {
    const template = rawTemplate !== null && typeof rawTemplate === 'object' ? rawTemplate : { value: rawTemplate ?? 'v' };
    const arraySeed = Array.isArray(rawArraySeed) ? rawArraySeed : ['cand-a'];
    const list = [];
    for (const key of FUZZ_KEYS) list.push(getter(template, key));
    for (const key of Object.keys(template)) list.push(getter(template, key));
    list.push(
      getThrowProxy(template), ownKeysThrowProxy(template), descThrowProxy(template), protoThrowProxy(template),
      revoked(template), revoked({ ...template }),
      getThrowProxy(arraySeed), ownKeysThrowProxy(arraySeed), descThrowProxy(arraySeed), protoThrowProxy(arraySeed),
      revoked(arraySeed), revoked([...arraySeed]),
      lengthThrowArray(arraySeed), hugeLengthArray(arraySeed), indexGetterArray(),
      [, , , ,], [getter(template, 'candidateId')], [{ candidateId: 'x' }, Symbol('bad')],
      ...ARRAY_METHODS.flatMap((m) => [withMethod(m, 1), withMethod(m, null), withMethod(m, 'x'), withMethod(m, () => { throw new Error('fuzz-array-method'); })]),
    );
    const circObj = { ...template };
    circObj.self = circObj;
    const circArr = ['serial'];
    circArr.push(circArr);
    list.push(null, undefined, 42, -1, Number.NaN, '', 'not-a-bench', Symbol('fuzz'), 1n, true, false, () => 'fn',
      circObj, circArr, [null], [1n, Symbol('x')]);
    return list;
  }

  function arrayHostiles(baseArr) {
    const template = { targetId: `esp32s3:${fuzzMac}`, projectKey: 'project-alpha', benchId: record.benchId, role: 'serial', candidateId: 'cand-x' };
    const list = objectHostiles(template, baseArr);
    // 数组元素位置注入：把敌意元素塞进正常数组的第 0 位
    for (const item of [getter(template, 'candidateId'), getter(template, 'role'), getter(template, 'benchId'),
      getThrowProxy(template), ownKeysThrowProxy(template), descThrowProxy(template), revoked(template),
      indexGetterArray(), lengthThrowArray(['x']), Symbol('elem'), 1n, null]) {
      const copy = [...baseArr];
      if (copy.length === 0) copy.push(item);
      else copy[0] = item;
      list.push(copy);
    }
    return list;
  }

  // 非抛错 getter 类别：getter 返回合法类型/合法样例值并记录读取次数。
  // reject 型契约必须返回既定失败且 reads === 0；其余函数至少不得抛原生异常或 fail-open。
  const LEGAL_GETTER_VALUES = {
    targetId: `esp32s3:${fuzzMac}`, projectKey: 'project-alpha', benchId: record.benchId,
    occupant: null, hostEvidence: evidence, stableDeviceId: stableId, candidateId: 'fuzz-candidate-a',
    reason: 'fuzz', role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial',
    serial: 'FUZZ-SERIAL-1', verified: true, profileRef: 'esp32s3', requester: null,
    executionHostRef: 'bench-ssh-a', options: {}, clues: [clue], existing: [clue], candidate: clue,
    mac: fuzzMac, uid24: '0123456789abcdef01234567', hostRef: 'bench-ssh',
    containerId: '12345678-1234-1234-1234-123456789ABC',
  };
  const legalGetterObject = (rawTemplate, key, counter) => {
    const template = rawTemplate !== null && typeof rawTemplate === 'object' && !Array.isArray(rawTemplate)
      ? rawTemplate
      : { value: rawTemplate };
    const obj = { ...template };
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    let legalValue;
    if (descriptor && 'value' in descriptor) legalValue = descriptor.value;
    else if (Object.prototype.hasOwnProperty.call(LEGAL_GETTER_VALUES, key)) legalValue = LEGAL_GETTER_VALUES[key];
    else legalValue = 'fuzz';
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() { counter.reads += 1; return legalValue; },
    });
    return obj;
  };
  const legalIndexGetterArray = (baseArr, counter) => {
    const arr = [...baseArr];
    const legalValue = arr.length > 0 ? arr[0] : 'fuzz-candidate-a';
    if (arr.length === 0) arr.push(undefined);
    Object.defineProperty(arr, '0', {
      enumerable: true,
      configurable: true,
      get() { counter.reads += 1; return legalValue; },
    });
    return arr;
  };

  let totalCalls = 0;
  const startedAt = Date.now();
  for (const bindingKey of Object.keys(FUZZ_CASES_BY_BINDING).sort()) {
    const { fn, baseArgs, isSafeResult } = FUZZ_CASES_BY_BINDING[bindingKey];
    const strictRejectAccessor = STRICT_REJECT_ACCESSOR_BINDINGS.has(bindingKey);
    const calls = [];
    const posCount = Math.min(Math.max(baseArgs.length, 1), 3);
    for (let pos = 0; pos < posCount; pos += 1) {
      const base = baseArgs[pos];
      const variants = Array.isArray(base) ? arrayHostiles(base) : objectHostiles(base, [clue, 'cand-a']);
      for (const v of variants) {
        const args = [...baseArgs];
        while (args.length <= pos) args.push(undefined);
        args[pos] = v;
        calls.push({ args, isLegalGetter: false, accessorCounters: [] });
      }
      if (Array.isArray(base)) {
        const counter = { reads: 0 };
        const args = [...baseArgs];
        while (args.length <= pos) args.push(undefined);
        args[pos] = legalIndexGetterArray(base, counter);
        calls.push({ args, isLegalGetter: true, accessorCounters: [counter] });
      } else if (base !== null && typeof base === 'object') {
        // 只对对象字段生成非抛错 getter（返回该字段的合法样例值）；原始值参数没有字段语义。
        const keys = new Set([...Object.keys(base), ...FUZZ_KEYS]);
        for (const key of keys) {
          const counter = { reads: 0 };
          const args = [...baseArgs];
          while (args.length <= pos) args.push(undefined);
          args[pos] = legalGetterObject(base, key, counter);
          calls.push({ args, isLegalGetter: true, accessorCounters: [counter] });
        }
      }
    }
    // 嵌套数组字段注入（roles/bindings/verifiedCapabilities/preconditions/clues）
    for (let pos = 0; pos < baseArgs.length; pos += 1) {
      const base = baseArgs[pos];
      if (base && typeof base === 'object' && !Array.isArray(base)) {
        for (const field of NESTED_ARRAY_KEYS) {
          if (!(field in base)) continue;
          for (const nv of [lengthThrowArray(['x']), indexGetterArray(), revoked(['x']), withMethod('some', 1), withMethod('map', null), withMethod('includes', 'x'), withMethod('filter', () => { throw new Error('m'); })]) {
            const args = [...baseArgs];
            args[pos] = { ...base, [field]: nv };
            calls.push({ args, isLegalGetter: false, accessorCounters: [] });
          }
        }
      }
    }
    for (const { args, isLegalGetter, accessorCounters } of calls) {
      totalCalls += 1;
      let value;
      assert.doesNotThrow(() => {
        value = fn(...args);
      }, `${bindingKey} threw a native exception`);
      let preview = '';
      try { preview = JSON.stringify(value && typeof value === 'object' ? { ok: value.ok, code: value.code, reason: value.reason } : value) ?? ''; } catch { preview = '[unprintable]'; }
      if (bindingKey === 'bench-identity.js:identityEvidenceVerdict') {
        // 该函数任何失败/异常路径（含撤销 Proxy、抛错 getter 等敌对输入）的顶层与 details 必须显式带 contextVerified:false。
        assert.equal(value !== null && typeof value === 'object', true, `${bindingKey} must return an object: ${preview}`);
        if (value.ok === true) {
          assert.equal(value.contextVerified, true, `${bindingKey} verified result must carry contextVerified:true: ${preview}`);
        } else {
          assert.equal(value.ok, false, `${bindingKey} must fail closed: ${preview}`);
          assert.equal(Object.hasOwn(value, 'contextVerified'), true, `${bindingKey} top-level contextVerified is missing: ${preview}`);
          assert.equal(value.contextVerified, false, `${bindingKey} top-level contextVerified must be false: ${preview}`);
          assert.equal(value.details !== null && typeof value.details === 'object', true, `${bindingKey} failure details must be an object: ${preview}`);
          assert.equal(Object.hasOwn(value.details, 'contextVerified'), true, `${bindingKey} details.contextVerified is missing: ${preview}`);
          assert.equal(value.details.contextVerified, false, `${bindingKey} details.contextVerified must be false: ${preview}`);
        }
      }
      if (strictRejectAccessor) {
        const readCount = accessorCounters.reduce((sum, counter) => sum + counter.reads, 0);
        assert.equal(readCount, 0, `${bindingKey} executed a non-throwing accessor getter`);
        if (isLegalGetter) {
          assert.equal(value !== null && typeof value === 'object' && value.ok === false, true, `${bindingKey} must fail closed on legal-returning accessor: ${preview}`);
        }
      }
      // 任何敌意输入都不得产出可被 isHostEvidence 认可（或伪造成 Host 证据）的对象。
      if (value !== null && typeof value === 'object') {
        assert.equal(hostEvidenceExports.isHostEvidence(value), false, `${bindingKey} produced Host evidence from hostile input`);
      }
      let safe = false;
      try {
        safe = isSafeResult(value, args) === true;
      } catch {
        safe = false;
      }
      assert.equal(safe, true, `${bindingKey} violated safe-result contract: ${preview}`);
      if (value && typeof value === 'object' && value.ok === false && 'details' in value) assert.doesNotThrow(() => JSON.stringify(value));
    }
  }
  // 严格 fail-closed 专项：review 红线点名入口在对应敌意输入上绝不返回 ok:true。
  const hostileCandidate = getter({ benchId: record.benchId, projectKey: 'project-alpha', targetId: `esp32s3:${fuzzMac}`, alias: 'x', profileRef: 'esp32s3', bindings: [{ role: 'serial' }], bindingRevision: 0 }, 'benchId');
  assert.equal(c.checkBenchIdCollision([], hostileCandidate).ok, false);
  assert.equal(c.checkDuplicateTarget([record], getter(record, 'targetId')).ok, false);
  assert.equal(c.candidateAmbiguityVerdict(revoked(['a'])).ok, false);
  assert.equal(c.candidateAmbiguityVerdict(lengthThrowArray([])).ok, false);
  assert.equal(c.candidateAmbiguityVerdict(indexGetterArray()).ok, false);
  assert.equal(c.deviceUseVerdict(getter({ occupant: 's1', requester: 's2' }, 'occupant')).ok, false);
  assert.equal(c.deviceUseVerdict(getThrowProxy({ occupant: 's1', requester: 's2' })).ok, false);
  assert.equal(c.resolveTargetId(getter({ targetId: `esp32s3:${fuzzMac}`, verified: true }, 'targetId')).ok, false);
  assert.equal(i.resolveTargetId(getter({ targetId: `esp32s3:${fuzzMac}`, verified: true }, 'targetId')).ok, false);
  assert.equal(i.equivalenceKeys(lengthThrowArray([])).ok, false);
  assert.equal(i.equivalenceKeys([clue], getter({}, 'executionHostRef')).ok, false);
  assert.equal(i.canonicalOwnershipKey(lengthThrowArray([])).ok, false);
  assert.equal(i.canonicalOwnershipKey([clue], getter({}, 'executionHostRef')).ok, false);
  const hostileVerdict = i.identityEvidenceVerdict(getter(sideA, 'hostEvidence'), sideA);
  assert.equal(hostileVerdict.ok, false);
  assert.equal(hostileVerdict.contextVerified, false);
  assert.equal(hostileVerdict.details.contextVerified, false);
  assert.equal(i.ownershipConflictVerdict(getter({ existing: [clue], candidate: [clue], existingProjectKey: 'project-alpha', candidateProjectKey: 'project-beta' }, 'existing')).ok, false);
  assert.equal(i.resolveBenchIdCollision(getter(deriveInput, 'projectKey'), [], 4).ok, false);
  assert.equal(i.resolveBenchIdCollision(deriveInput, lengthThrowArray([]), 4).ok, false);
  assert.equal(c.deriveBenchIdWithSalt(getter(deriveInput, 'projectKey'), 1).ok, false);
  assert.equal(c.validateBinding(getter(binding, 'stableDeviceId'), evidence).ok, false);
  assert.equal(c.validateBenchRecord(getter(record, 'benchId'), [evidence]).ok, false);
  assert.equal(i.ownershipConflictVerdict({}).ok, false);
  const foreignScope = i.ownershipConflictVerdict({
    existing: [clue], candidate: [clue], existingProjectKey: 'project-alpha', candidateProjectKey: 'project-beta', options: getter({}, 'executionHostRef'),
  });
  assert.equal(foreignScope.ok, false);

  // fuzz 生成的敌意调用结果一律不得成为 isHostEvidence 认可的真实证据
  for (const forged of [ {}, i.equivalenceKeys([clue]), c.deriveRttChannel(rttInput) ]) {
    assert.equal(hostEvidenceExports.isHostEvidence(forged), false);
  }
  assert.ok(Date.now() - startedAt < 5000, `fuzz too slow: ${Date.now() - startedAt}ms for ${totalCalls} calls`);
  assert.ok(totalCalls >= 4000, `expected >=4000 fuzz calls, got ${totalCalls}`);
  assert.equal(isHostEvidence(eqResult), false);
});
