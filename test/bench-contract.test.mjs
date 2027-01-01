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
  bindableRoleProblem,
  candidateAmbiguityVerdict,
  channelCardProblem,
  checkBenchIdCollision,
  checkDuplicateTarget,
  compareExpectedRevision,
  deriveRttChannel,
  deriveSshStatus,
  deviceUseVerdict,
  forbiddenSecretFailure,
  hasRequiredConflictCodes,
  identitySourceFailure,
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
  deriveBenchId,
  equivalenceKeys,
  identityEvidenceVerdict,
  ownershipConflictVerdict,
  resolveTargetId,
  resolveTargetProfile,
  sha256Hex,
  verifyBenchId,
} from '../host/bench-identity.js';

const MAC = 'AA:BB:CC:DD:EE:01';
const MAC_OTHER = 'AA:BB:CC:DD:EE:02';
const UID24 = '0123456789abcdef01234567';
const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
const FINGERPRINT_OTHER = `SHA256:${'B'.repeat(43)}`;
const SERIAL = 'ABC123';
const CONTAINER = '{12345678-1234-1234-1234-123456789ABC}';
const CONTAINER_OTHER = '{87654321-4321-4321-4321-CBA987654321}';
const PNP_PARENT = 'USB\\VID_303A&PID_1001\\5&1a2b3c&0&1';
const PROJECT_A = 'project-alpha';
const PROJECT_B = 'project-beta';

const serialId = (overrides = {}) => createStableDeviceId({
  role: 'serial',
  kind: 'usb-serial',
  identitySource: IDENTITY_SOURCE.USB_DESCRIPTOR_SERIAL,
  serial: SERIAL,
  ...overrides,
});

const macId = (role = 'probe', overrides = {}) => createStableDeviceId({
  role,
  kind: 'usb-mac',
  identitySource: IDENTITY_SOURCE.USB_MAC,
  mac: MAC,
  ...overrides,
});

const sshId = (overrides = {}) => createStableDeviceId({
  role: 'ssh',
  kind: 'ssh-host',
  identitySource: IDENTITY_SOURCE.SSH_CONFIGURED_HOST_KEY,
  hostRef: 'bench-host-1',
  hostKeyFingerprint: FINGERPRINT,
  ...overrides,
});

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
  credentialRef: 'credential-ref-1',
  ...overrides,
});

const BASE_BENCH_ID = deriveBenchId({
  projectKey: PROJECT_A,
  profileRef: 'esp32s3',
  targetId: `esp32s3:${MAC}`,
  roles: ['serial', 'probe'],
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
    const result = createStableDeviceId(item.input);
    assert.equal(result.ok, true, `${item.label}: ${JSON.stringify(result)}`);
    assert.equal(result.stableDeviceId, item.expected, item.label);
    assert.equal(result.caseSensitive, item.caseSensitive, item.label);
    const parsed = parseStableDeviceId(result.stableDeviceId);
    assert.equal(parsed.ok, true, `${item.label} parse`);
    assert.equal(parsed.kind, item.input.kind);
  }

  // 大小写不敏感 kind：同值不同大小写映射到同一 ID / 等价键。
  const pnpUpper = createStableDeviceId({ role: 'probe', kind: 'pnp-serial', identitySource: 'pnp-serial-verified', serial: 'AB-12' });
  const pnpLower = createStableDeviceId({ role: 'probe', kind: 'pnp-serial', identitySource: 'pnp-serial-verified', serial: 'ab-12' });
  assert.equal(pnpUpper.stableDeviceId, pnpLower.stableDeviceId);
  const macLower = createStableDeviceId({ role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC.toLowerCase() });
  const macUpper = createStableDeviceId({ role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC });
  assert.equal(macLower.stableDeviceId, macUpper.stableDeviceId);
  const uidUpper = createStableDeviceId({ role: 'target', kind: 'chip-uid24', identitySource: 'chip-uid24', uid24: UID24.toUpperCase() });
  const uidLower = createStableDeviceId({ role: 'target', kind: 'chip-uid24', identitySource: 'chip-uid24', uid24: UID24 });
  assert.equal(uidUpper.stableDeviceId, uidLower.stableDeviceId);

  // 大小写敏感 kind：USB serial 同值不同大小写必须是不同设备 ID。
  const serialLower = serialId({ serial: 'abc123' });
  const serialUpper = serialId({ serial: 'ABC123' });
  assert.notEqual(serialLower.stableDeviceId, serialUpper.stableDeviceId);

  // SSH：hostRef 或指纹变化 → 不同 ID；私有指纹载荷大小写敏感。
  assert.notEqual(sshId({ hostRef: 'bench-host-2' }).stableDeviceId, sshId().stableDeviceId);
  assert.notEqual(sshId({ hostKeyFingerprint: FINGERPRINT_OTHER }).stableDeviceId, sshId().stableDeviceId);
  const fingerprintLower = `SHA256:${'a'.repeat(43)}`;
  assert.notEqual(
    createStableDeviceId({
      role: 'ssh',
      kind: 'ssh-host',
      identitySource: 'ssh-configured-host-key',
      hostRef: 'bench-host-1',
      hostKeyFingerprint: fingerprintLower,
    }).stableDeviceId,
    sshId().stableDeviceId,
    'SSH 指纹载荷大小写敏感',
  );

  // VID/PID：不进入 stableDeviceId，只作为辅助证据。
  const vidA = serialId({ vendorId: '303A', productId: '1001' });
  const vidB = serialId({ vendorId: '0483', productId: '5740' });
  assert.equal(vidA.stableDeviceId, vidB.stableDeviceId, 'VID/PID 变化不改变 serial 稳定键');
  assert.equal(vidA.auxiliary.vidPid, '303A:1001');
  assert.equal(vidB.auxiliary.vidPid, '0483:5740');
  const vidAReplay = serialId({ vendorId: '303A', productId: '1001' });
  assert.equal(identityEvidenceVerdict(vidA, vidAReplay).ok, true);
  const cloneVerdict = identityEvidenceVerdict(vidA, vidB);
  assert.equal(cloneVerdict.ok, false);
  assert.equal(cloneVerdict.code, 'bench/identity-mismatch');
  assert.equal(cloneVerdict.reason, 'vid-pid-mismatch');
  const vidOnly = serialId();
  assert.equal(identityEvidenceVerdict(vidOnly, vidA).ok, true, '缺少辅助证据时不误判不一致');
  const missingEvidence = identityEvidenceVerdict(vidA, { stableDeviceId: vidA.stableDeviceId, auxiliary: { vidPid: null } });
  assert.equal(missingEvidence.ok, true);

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

  const esp = resolveTargetId({ profileRef: 'esp32s3', targetId: 'esp32s3:aa:bb:cc:dd:ee:01' });
  assert.equal(esp.ok, true);
  assert.equal(esp.targetId, `esp32s3:${MAC}`);
  assert.equal(esp.profileRef, 'esp32s3');
  assert.equal(esp.idKind, 'mac');

  const espFromMac = resolveTargetId({ profileRef: 'esp32s3', mac: MAC.toLowerCase() });
  assert.equal(espFromMac.ok, true);
  assert.equal(espFromMac.targetId, `esp32s3:${MAC}`);

  const u5 = resolveTargetId({ profileRef: 'stm32u5a5', targetId: `stm32u5a5:${UID24.toUpperCase()}` });
  assert.equal(u5.ok, true);
  assert.equal(u5.targetId, `stm32u5a5:${UID24}`, 'stm32u5a5 targetId 统一小写 24-hex');
  const u5FromUid = resolveTargetId({ profileRef: 'stm32u5a5', uid24: UID24.toUpperCase() });
  assert.equal(u5FromUid.ok, true);
  assert.equal(u5FromUid.targetId, `stm32u5a5:${UID24}`);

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
      { profileRef: 'esp32s3', targetId: `stm32u5a5:${UID24}` },
      'bench/identity-mismatch',
    ],
    [
      { profileRef: 'esp32s3', targetId: null },
      'bench/target-unverified',
    ],
    [
      { profileRef: 'esp32s3', targetId: 'esp32s3:bad-mac' },
      'bench/target-unverified',
    ],
    [
      { profileRef: 'stm32u5a5', targetId: 'stm32u5a5:1234' },
      'bench/target-unverified',
    ],
    [
      { profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, verified: false },
      'bench/target-unverified',
    ],
    [
      { targetId: 'COM3' },
      'bench/target-unverified',
    ],
    [
      { targetId: 'esp32s3:\\\\.\\COM3' },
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

  const base = deriveBenchId({
    projectKey: PROJECT_A,
    profileRef: 'esp32s3',
    targetId: `esp32s3:${MAC}`,
    roles: ['serial', 'probe'],
  });
  assert.equal(base.ok, true);
  assert.match(base.benchId, BENCH_ID_PATTERN);
  assert.match(base.benchId, /^bench-[0-9a-f]{32}$/);
  assert.equal(base.hashBits >= 128, true);
  assert.equal(base.benchId.length, 'bench-'.length + 32);

  const reordered = deriveBenchId({
    projectKey: PROJECT_A,
    profileRef: 'esp32s3',
    targetId: `esp32s3:${MAC.toLowerCase()}`,
    roles: ['probe', 'serial', 'probe'],
  });
  assert.equal(reordered.ok, true);
  assert.equal(reordered.benchId, base.benchId, 'role-set 顺序/重复不影响 benchId');

  const variants = [
    { projectKey: PROJECT_B, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial', 'probe'] },
    { projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC_OTHER}`, roles: ['serial', 'probe'] },
    { projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'] },
    { projectKey: PROJECT_A, profileRef: 'stm32u5a5', targetId: `stm32u5a5:${UID24}`, roles: ['serial', 'probe'] },
  ];
  for (const input of variants) {
    const result = deriveBenchId(input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.notEqual(result.benchId, base.benchId, JSON.stringify(input));
  }

  assert.equal(deriveBenchId({ profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'] }).code, 'bench/scope-required');
  assert.equal(deriveBenchId({ projectKey: '  ', profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'] }).code, 'bench/scope-required');
  assert.equal(deriveBenchId({ projectKey: PROJECT_A, profileRef: 'arm-cortex-m', targetId: 'arm-cortex-m:X', roles: ['serial'] }).code, 'bench/target-profile-unsupported');
  assert.equal(deriveBenchId({ projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: null, roles: ['serial'] }).code, 'bench/target-unverified');
  assert.equal(deriveBenchId({ projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['rtt'] }).code, 'bench/rtt-not-bindable');
  assert.equal(deriveBenchId({ projectKey: PROJECT_A, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['debug'] }).code, 'bench/unsupported-binding-role');

  const record = benchRecord({ benchId: base.benchId });
  const verified = verifyBenchId(record);
  assert.equal(verified.ok, true);
  assert.equal(verified.benchId, record.benchId);
  const tampered = verifyBenchId({ ...record, benchId: `bench-${'0'.repeat(32)}` });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'bench/id-collision');
  assert.equal(tampered.reason, 'bench-id-derivation-mismatch');

  // 碰撞检测：同 benchId 不同 projectKey/targetId → bench/id-collision，拒绝覆盖。
  const existing = { benchId: base.benchId, projectKey: PROJECT_A, targetId: `esp32s3:${MAC}` };
  const sameIdentity = { benchId: base.benchId, projectKey: PROJECT_A, targetId: `esp32s3:${MAC}` };
  assert.equal(checkBenchIdCollision([existing], sameIdentity).ok, true);
  for (const candidate of [
    { benchId: base.benchId, projectKey: PROJECT_B, targetId: `esp32s3:${MAC}` },
    { benchId: base.benchId, projectKey: PROJECT_A, targetId: `esp32s3:${MAC_OTHER}` },
  ]) {
    const result = checkBenchIdCollision([existing], candidate);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'bench/id-collision');
    assert.equal(result.reason, 'bench-id-collision');
  }
  const otherId = deriveBenchId({ projectKey: PROJECT_B, profileRef: 'esp32s3', targetId: `esp32s3:${MAC}`, roles: ['serial'] });
  assert.equal(checkBenchIdCollision([existing], { benchId: otherId.benchId, projectKey: PROJECT_B, targetId: `esp32s3:${MAC}` }).ok, true);

  // 项目内 targetId 唯一：同项目同 target 不同 benchId → bench/duplicate-target。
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
  assert.equal(compareExpectedRevision(3, 3).ok, true);
  assert.equal(compareExpectedRevision(undefined, 3).ok, true);
  assert.equal(compareExpectedRevision(null, 3).ok, true);
  for (const [expected, actual] of [[1, 2], [0, 1], [-1, 0], [1.5, 1.5], ['1', 1]]) {
    const result = compareExpectedRevision(expected, actual);
    assert.equal(result.ok, false, `${String(expected)} vs ${String(actual)}`);
    assert.equal(result.code, 'bench/revision-conflict');
  }
});

test('P1 Binding schema 正反例：角色/字段一致、SSH 凭据引用、禁私钥口令', () => {
  const validBindings = [
    ['serial 不带 probeRef', serialBinding()],
    ['probe 可带 probeRef/deviceRef', probeBinding()],
    [
      'power 绑定 pnp-serial',
      {
        role: 'power',
        stableDeviceId: createStableDeviceId({
          role: 'power',
          kind: 'pnp-serial',
          identitySource: 'emk-pnp-serial',
          serial: 'emk-77',
        }).stableDeviceId,
        identitySource: 'emk-pnp-serial',
      },
    ],
    [
      'logic 绑定 usb-mac',
      {
        role: 'logic',
        stableDeviceId: macId('logic').stableDeviceId,
        identitySource: 'usb-mac',
        deviceRef: `esp32s3:${MAC}`,
      },
    ],
    ['ssh 绑定 hostRef + 指纹 + credentialRef', sshBinding()],
    ['ssh 允许 fingerprint 别名字段', sshBinding({ hostKeyFingerprint: undefined, fingerprint: FINGERPRINT })],
  ];
  for (const [label, binding] of validBindings) {
    const result = validateBinding(binding);
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
  }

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
      stableDeviceId: createStableDeviceId({ role: 'target', kind: 'chip-uid24', identitySource: 'chip-uid24', uid24: UID24 }).stableDeviceId,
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
    ['ssh mDNS 候选来源不可进入绑定', sshBinding({ identitySource: 'mdns-discovery' }), 'bench/unstable-device-id'],
    ['ssh 缺 hostRef', sshBinding({ hostRef: undefined }), 'bench/target-unverified'],
    ['ssh 缺指纹', sshBinding({ hostKeyFingerprint: undefined }), 'bench/target-unverified'],
    ['ssh 指纹与稳定 ID 不一致', sshBinding({ hostKeyFingerprint: FINGERPRINT_OTHER }), 'bench/identity-mismatch'],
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

  // 私钥块值本身（不是字段名）也被拒绝。
  const keyMaterial = ['-----BEGIN', 'PRIVATE KEY-----', 'fake-body', '-----END', 'PRIVATE KEY-----'].join(' ');
  const secretBlock = forbiddenSecretFailure({ note: keyMaterial }, 'binding');
  assert.equal(secretBlock.code, 'bench/secret-field-forbidden');
  assert.equal(forbiddenSecretFailure({ ...sshBinding(), nested: { privateKey: 'x' } }, 'binding').code, 'bench/secret-field-forbidden');

  // bindings 数组：重复 role / stableDeviceId → bench/duplicate-binding。
  assert.equal(validateBindings([serialBinding(), probeBinding(), sshBinding()]).ok, true);
  const duplicateRole = validateBindings([serialBinding(), serialBinding()]);
  assert.equal(duplicateRole.ok, false);
  assert.equal(duplicateRole.code, 'bench/duplicate-binding');
  assert.equal(duplicateRole.reason, 'duplicate-binding-role');
  assert.equal(validateBindings('not-array').code, 'bench/invalid-binding');
});

test('P1 Bench 记录 schema 正反例：角色唯一、revision 非负整数、profile 限制', () => {
  const valid = benchRecord();
  const validResult = validateBenchRecord(valid);
  assert.equal(validResult.ok, true, JSON.stringify(validResult));
  assert.equal(validResult.target.targetId, `esp32s3:${MAC}`);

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
  assert.equal(validateBenchRecord(validU5).ok, true);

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
    ['bindingRevision 负数', benchRecord({ bindingRevision: -1 }), 'bench/invalid-bench'],
    ['bindingRevision 非整数', benchRecord({ bindingRevision: 1.5 }), 'bench/invalid-bench'],
    ['bindingRevision 字符串', benchRecord({ bindingRevision: '0' }), 'bench/invalid-bench'],
    ['重复 role binding', benchRecord({ bindings: [serialBinding(), serialBinding()] }), 'bench/duplicate-binding'],
    ['bindings 非数组', benchRecord({ bindings: 'x' }), 'bench/invalid-binding'],
    ['保留私钥字段', benchRecord({ privateKey: 'x' }), 'bench/secret-field-forbidden'],
    ['未知字段', benchRecord({ extra: true }), 'bench/invalid-bench'],
    ['绑定内 arm deviceRef', benchRecord({ bindings: [probeBinding({ deviceRef: 'arm-cortex-m:X' })] }), 'bench/target-profile-unsupported'],
  ];
  for (const [label, record, code] of rejections) {
    // benchRecord 内部会先 deriveBenchId；arm-cortex-m 之类非法输入用显式 benchId 构造后再校验。
    const result = validateBenchRecord(record);
    assert.equal(result.ok, false, `${label} 应被拒绝`);
    assert.equal(result.code, code, `${label}: ${JSON.stringify(result)}`);
  }

  // 字段缺失最终仍返回稳定的 bench 冲突码（不抛异常）。
  const missing = { ...valid };
  delete missing.projectKey;
  assert.equal(validateBenchRecord(missing).code, 'bench/invalid-bench');
  delete missing.benchId;
  missing.projectKey = '';
  assert.equal(validateBenchRecord(missing).code, 'bench/invalid-bench');
});

test('P1 物理等价组：同设备多接口/别名同组，不同物理单元键不同，角色区分共享等价', () => {
  const unitClues = [
    {
      role: 'serial',
      kind: 'usb-serial',
      identitySource: 'usb-descriptor-serial',
      serial: SERIAL,
      containerId: CONTAINER,
    },
    {
      role: 'probe',
      kind: 'usb-mac',
      identitySource: 'usb-mac',
      mac: MAC.toLowerCase(),
      containerId: CONTAINER,
    },
    {
      role: 'target',
      kind: 'usb-mac',
      identitySource: 'usb-mac',
      mac: MAC,
      pnpParent: PNP_PARENT,
    },
  ];
  const full = equivalenceKeys(unitClues);
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.equal(full.scope, 'local');
  assert.equal(full.keys.length, 4);
  assert.ok(full.keys.some((key) => key === `${EQUIVALENCE_KEY_PREFIX}:local:serial:${SERIAL}`));
  assert.ok(full.keys.some((key) => key === `${EQUIVALENCE_KEY_PREFIX}:local:mac:${MAC}`));
  assert.ok(full.keys.some((key) => key === `${EQUIVALENCE_KEY_PREFIX}:local:container:${CONTAINER.slice(1, -1).toUpperCase()}`));
  assert.ok(full.keys.some((key) => key === `${EQUIVALENCE_KEY_PREFIX}:local:pnp-parent:${PNP_PARENT.toUpperCase()}`));
  assert.match(full.ownershipKey, new RegExp(`^${OWNERSHIP_KEY_PREFIX}:[0-9a-f]{32}$`));
  assert.equal(full.ownershipKey.length, OWNERSHIP_KEY_PREFIX.length + 1 + 32);
  assert.equal(full.canonicalKey, full.ownershipKey);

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
    { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL, containerId: CONTAINER },
    { role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC, containerId: CONTAINER, pnpParent: PNP_PARENT },
  ];
  const splitB = [
    { role: 'target', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC.toLowerCase(), pnpParent: PNP_PARENT },
    { containerId: CONTAINER },
    { kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL },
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
  const probeEq = equivalenceKeys([{ role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC }]);
  const targetEq = equivalenceKeys([{ role: 'target', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC }]);
  assert.deepEqual(probeEq.keys, targetEq.keys);
  assert.equal(probeEq.ownershipKey, targetEq.ownershipKey);
  const probeViaStable = equivalenceKeys([{ stableDeviceId: probeId.stableDeviceId }]);
  const targetViaStable = equivalenceKeys([{ stableDeviceId: targetId.stableDeviceId }]);
  assert.equal(probeViaStable.ownershipKey, targetViaStable.ownershipKey, '显式角色 ID 也归入同一物理等价组');

  // 不同物理单元：不同 MAC / serial / container → 键集合与主键均不同。
  const other = equivalenceKeys([
    { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ZZZ999', containerId: CONTAINER_OTHER },
    { role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC_OTHER, containerId: CONTAINER_OTHER },
  ]);
  assert.equal(other.ok, true);
  assert.notEqual(other.ownershipKey, full.ownershipKey);
  for (const key of other.keys) assert.equal(full.keys.includes(key), false, `键重叠：${key}`);

  // 非法线索：缺来源 serial、路径回退、空容器、无别名、空清单、秘密字段。
  const clueRejections = [
    [[{ serial: 'ABC123' }], 'bench/unstable-device-id', 'identity-source-required'],
    [[{ kind: 'usb-serial', serial: 'COM3', identitySource: 'usb-descriptor-serial' }], 'bench/unstable-device-id', 'locator-or-path'],
    [[{ containerId: 'not-a-guid' }], 'bench/unstable-device-id', 'invalid-container-id'],
    [[{ role: 'probe' }], 'bench/unstable-device-id', 'clue-has-no-alias'],
    [[], 'bench/unstable-device-id', 'clues-required'],
    [[{ containerId: CONTAINER, privateKey: 'x' }], 'bench/secret-field-forbidden', 'secret-field-forbidden'],
  ];
  for (const [clues, code, reason] of clueRejections) {
    const result = equivalenceKeys(clues);
    assert.equal(result.ok, false, JSON.stringify(clues));
    assert.equal(result.code, code);
    assert.equal(result.reason, reason);
  }
});

test('P1 跨项目等价别名冲突：任一等价别名命中同一等价组即判冲突，主机作用域隔离远端外设', () => {
  const existingClues = [
    { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL, containerId: CONTAINER },
    { role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC, containerId: CONTAINER },
  ];
  // 用任一别名（containerId / MAC / serial / 显式 stableDeviceId）跨项目查询。
  const candidateAliasCases = [
    [{ containerId: CONTAINER }],
    [{ kind: 'usb-mac', identitySource: 'usb-mac', mac: MAC.toLowerCase() }],
    [{ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL }],
    [{ stableDeviceId: serialId().stableDeviceId }],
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

  // 远端 SSH 主机外设归该主机：同 serial 本机 vs 远端不混同；同远端主机内仍判定冲突。
  const localClues = [{ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL }];
  const remoteClues = [{ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL, executionHostRef: 'remote-lab-1' }];
  const localEq = equivalenceKeys(localClues);
  const remoteEq = equivalenceKeys(remoteClues);
  assert.equal(localEq.ok, true);
  assert.equal(remoteEq.ok, true);
  assert.equal(remoteEq.scope, 'ssh:remote-lab-1');
  assert.equal(localEq.scope, 'local');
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

  const remoteSameHost = [{ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL, executionHostRef: 'remote-lab-1' }];
  const remoteConflict = ownershipConflictVerdict({
    existing: remoteClues,
    candidate: remoteSameHost,
    existingProjectKey: PROJECT_A,
    candidateProjectKey: PROJECT_B,
  });
  assert.equal(remoteConflict.ok, false);
  assert.equal(remoteConflict.code, 'bench/device-already-bound');
  assert.equal(remoteConflict.details.scope, 'ssh:remote-lab-1');

  // 同一等价组里混入本机与远端线索 → identity-mismatch（禁止混同）。
  const mixed = equivalenceKeys([
    { kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL },
    { kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL, executionHostRef: 'remote-lab-1' },
  ]);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.code, 'bench/identity-mismatch');
  assert.equal(mixed.reason, 'mixed-host-scope');

  // 远端外设与 SSH 主机本身身份分离：ssh-host 身份不等同远端主机上的外设 serial。
  const sshEq = equivalenceKeys([{ stableDeviceId: sshId().stableDeviceId }]);
  const remoteSerialEq = equivalenceKeys([{ kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: SERIAL, executionHostRef: 'remote-lab-1' }]);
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
});

test('P1 SSH 在线状态：configured/reachable/host-key/auth/occupied 与 controllable 条件', () => {
  const unconfigured = deriveSshStatus({});
  assert.equal(unconfigured.channel, 'ssh');
  assert.equal(unconfigured.bound, false);
  assert.equal(unconfigured.identityStatus, 'unbound');
  assert.equal(unconfigured.liveState, 'offline');
  assert.equal(unconfigured.controllable, false);
  assert.equal(unconfigured.reason, 'ssh-unconfigured');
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

  const unreachable = deriveSshStatus({ configured: true, reachable: false });
  assert.equal(unreachable.identityStatus, 'bound');
  assert.equal(unreachable.bound, true);
  assert.equal(unreachable.liveState, 'offline');
  assert.equal(unreachable.controllable, false);
  assert.equal(unreachable.reason, 'ssh-unreachable');

  const reachable = deriveSshStatus({ configured: true, reachable: true, hostKeyVerified: false });
  assert.equal(reachable.liveState, 'reachable');
  assert.equal(reachable.controllable, false);
  assert.equal(reachable.reason, 'ssh-host-key-unverified');

  const hostKey = deriveSshStatus({ configured: true, reachable: true, hostKeyVerified: true, authReady: false });
  assert.equal(hostKey.liveState, 'host-key-verified');
  assert.equal(hostKey.controllable, false);
  assert.equal(hostKey.reason, 'ssh-auth-not-ready');

  const online = deriveSshStatus({ configured: true, reachable: true, hostKeyVerified: true, authReady: true });
  assert.equal(online.liveState, 'verified-online');
  assert.equal(online.controllable, true);
  assert.equal(online.reason, 'ssh-controllable');
  assert.ok(online.verifiedCapabilities.includes('ssh'));
  assert.ok(online.verifiedCapabilities.includes('control'));
  assert.equal(online.unverifiedCapabilities.length, 0);
  assert.ok(online.availableActions.length > 0);
  assert.equal(channelCardProblem(online), null);

  const occupied = deriveSshStatus({
    configured: true,
    reachable: true,
    hostKeyVerified: true,
    authReady: true,
    sessionOccupied: true,
    occupiedReason: 'debug-session-active',
  });
  assert.equal(occupied.liveState, 'occupied');
  assert.equal(occupied.controllable, false);
  assert.equal(occupied.occupied, true);
  assert.equal(occupied.occupiedReason, 'debug-session-active');
  assert.equal(occupied.reason, 'ssh-session-occupied');
  assert.equal(channelCardProblem(occupied), null);
  const occupiedDefault = deriveSshStatus({
    configured: true,
    reachable: true,
    hostKeyVerified: true,
    authReady: true,
    sessionOccupied: true,
  });
  assert.equal(occupiedDefault.occupiedReason, 'session-occupied');

  // 真值表：controllable 仅由 configured && reachable && hostKeyVerified && authReady && !occupied 决定。
  for (const configured of [false, true]) {
    for (const reach of [false, true]) {
      for (const hostKeyOk of [false, true]) {
        for (const authOk of [false, true]) {
          for (const occupiedFlag of [false, true]) {
            const status = deriveSshStatus({
              configured,
              reachable: reach,
              hostKeyVerified: hostKeyOk,
              authReady: authOk,
              sessionOccupied: occupiedFlag,
            });
            const expected = configured && reach && hostKeyOk && authOk && !occupiedFlag;
            assert.equal(status.controllable, expected, JSON.stringify({ configured, reach, hostKeyOk, authOk, occupiedFlag }));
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

  // 卡片校验反例。
  const card = deriveRttChannel({ probeProtocolSupportsRtt: true });
  assert.equal(channelCardProblem(card), null);
  assert.match(channelCardProblem({ ...card, channel: 'mystery' }), /unknown channel/);
  assert.match(channelCardProblem({ ...card, bound: 'no' }), /bound/);
  assert.match(channelCardProblem({ ...card, identityStatus: 'weird' }), /identityStatus/);
  assert.match(channelCardProblem({ ...card, liveState: 'weird' }), /liveState/);
  const missingField = { ...card };
  delete missingField.reason;
  assert.match(channelCardProblem(missingField), /missing reason/);
  assert.match(channelCardProblem({ ...card, verifiedCapabilities: [1] }), /string array/);
});

test('P1 歧义与占用判定：bench/device-ambiguous、bench/device-in-use', () => {
  assert.deepEqual(candidateAmbiguityVerdict(['dev-a']), { ok: true, ambiguous: false, candidate: 'dev-a' });
  assert.deepEqual(candidateAmbiguityVerdict([]), { ok: true, ambiguous: false, candidate: null });
  const ambiguous = candidateAmbiguityVerdict(['dev-a', 'dev-b']);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'bench/device-ambiguous');
  assert.equal(ambiguous.reason, 'device-ambiguous');
  assert.equal(candidateAmbiguityVerdict('nope').code, 'bench/invalid-binding');

  assert.equal(deviceUseVerdict({}).ok, true);
  assert.equal(deviceUseVerdict({ occupant: 'session-1', requester: 'session-1' }).ok, true);
  const inUse = deviceUseVerdict({ occupant: 'session-1', requester: 'session-2' });
  assert.equal(inUse.ok, false);
  assert.equal(inUse.code, 'bench/device-in-use');
  assert.equal(inUse.reason, 'device-in-use');
});
