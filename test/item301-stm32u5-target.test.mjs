import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARM_CORTEX_M_TARGET_PROFILE,
  ESP32S3_TARGET_PROFILE,
  STM32U5A5_ACCESS_DOMAINS,
  STM32U5A5_CHIP_IDENTITY,
  STM32U5A5_DBGMCU_DEV_ID,
  STM32U5A5_DEV_ID,
  STM32U5A5_DEV_ID_HEX,
  STM32U5A5_TARGET_PROFILE,
  TARGET_PROFILE_ARM_CORTEX_M,
  TARGET_PROFILE_ESP32S3,
  TARGET_PROFILE_STM32U5A5,
  TargetProfileRegistry,
  assertStm32U5A5AccessPolicy,
  assertStm32U5A5FlashRange,
  createDefaultTargetProfileRegistry,
  parseTargetDeviceRef,
  resolveStm32U5AccessPolicyAliases,
  validateStm32U5A5AccessPolicy,
  validateStm32U5A5FlashRange,
  verifyEsp32S3Identity,
  verifyStm32U5A5Identity,
} from '../host/target-profile-registry.js';
import {
  CMSIS_DAP_V2_PROBE_PROFILE,
  ESP32S3_PROBE_PROFILE,
  probeProfileSupportsTarget,
  probeTargetCompatibilityProblem,
} from '../host/probe-registry.js';
import {
  DEBUG_OPENOCD_CAPABILITY_MATRIX,
  DEBUG_OPENOCD_EXPECTED_VERSION,
  DEBUG_OPENOCD_METHODS,
  DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  DEBUG_OPENOCD_PROFILE_SWD,
  DEBUG_OPENOCD_STM32U5_CHIP_IDENTITY,
  DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
  DEBUG_OPENOCD_STM32U5_TARGET_CHIP,
  DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
  DEBUG_OPENOCD_STM32U5_TARGET_NAME,
  DEBUG_OPENOCD_VERSION_MATRIX,
  buildOpenOcdArgs,
  composeOpenOcdBinding,
  createOpenOcdAdapter,
  openOcdRegisterName,
  openOcdVersionAllowed,
  resolveOpenOcdBackendBinding,
  resolveOpenOcdChipIdentity,
  resolveOpenOcdVersionPolicy,
} from '../host/debug-openocd-adapter.js';
import {
  DEBUG_BACKEND_CAPABILITIES,
  createDebugBackendAdapter,
  createOpenOcdDebugBackendAdapter,
} from '../host/debug-backend-adapter.js';
import { createDebugSession } from '../host/debug-session.js';
import { createCmsisDapV2Provider } from '../host/probe-cmsis-dap-v2.js';
import {
  USB_ENDPOINT_DIRECTION_IN,
  WINDOWS_CMSIS_ENUMERATION_SCRIPT,
  WINUSB_PIPE_TYPE_BULK,
  WINUSB_PIPE_TYPE_CONTROL,
  WINUSB_PIPE_TYPE_INTERRUPT,
  WINUSB_PIPE_TYPE_ISOCHRONOUS,
  readWindowsCmsisDapV2Devices,
  selectWinUsbBulkInMaxPacketSize,
} from '../host/cmsis-dap-winusb-reader.js';
import { FLASH_LIVE_AUTH } from '../host/actions.js';
import { normalizeFlashBackendRequest } from '../host/flash-backend-contract.js';
import { createDeviceClaimStore } from '../host/device-claim-store.js';
import { persistentTargetIdentity } from '../host/persistent-session-store.js';
import { canonicalTargetDeviceId, targetDeviceIdProblem } from '../host/devsession-contract.js';
import { createOpenOcdFlashBackend } from '../host/flash-openocd-backend.js';
import { createFlashRecordStore } from '../host/flash-records.js';
import { createHostServices, createProductionDebugFlashCapability } from '../app/services.mjs';
import { createMainHost } from '../app/main.mjs';
import { rdpLevelFromFlashOptr } from '../host/target-profile-registry.js';
import { stm32U5SecurityEvidenceDigest } from '../host/stm32u5-security-evidence.js';
import { parseElfBuffer } from '../host/debug-elf.js';
import { tclScriptFor } from '../host/debug-openocd-adapter.js';
import { createDeviceService } from '../host/device-service.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { actionHarness } from './action-harness.mjs';

const SWD_FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd-swd.mjs', import.meta.url));
const ESP_FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const U5_SERIAL = 'SN-U5-TEST-0001';
const U5_UID = '0123456789ABCDEF01234567';

function u5FakeOpenOcdEnv(extra = {}) {
  return {
    FAKE_OPENOCD_MODE: 'normal',
    FAKE_OPENOCD_VERSION: 'v0.12.0-esp32-20240318',
    FAKE_SWD_LOG_SERIAL: U5_SERIAL,
    FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap.cfg',
    FAKE_SWD_EXPECT_TARGET: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
    FAKE_SWD_TARGET_NAME: DEBUG_OPENOCD_STM32U5_TARGET_NAME,
    FAKE_SWD_IDENTITY_REGISTER: DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
    FAKE_SWD_CHIP_IDCODE: '0x10036481',
    FAKE_SWD_OPTR: '0x000000aa',
    FAKE_SWD_UID: '0x01234567,0x89abcdef,0x01234567',
    ...extra,
  };
}

const normVirtualPath = (filePath) => String(filePath).replace(/\\/g, '/');

function createVirtualFileSystem(files = {}) {
  const store = new Map(Object.entries(files).map(([filePath, content]) => [normVirtualPath(filePath), content]));
  return {
    files: store,
    async stat(filePath) {
      const key = normVirtualPath(filePath);
      if (!store.has(key)) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
      return { isFile: () => true, size: store.get(key).byteLength };
    },
    async readFile(filePath) {
      const key = normVirtualPath(filePath);
      if (!store.has(key)) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
      return store.get(key);
    },
  };
}

function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function standardU5Probe(extra = {}) {
  return {
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    id: CMSIS_DAP_V2_PROBE_PROFILE.id,
    kind: 'winusb',
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { swd: true, jtag: true },
    capabilityVerification: 'verified',
    capabilitySource: 'measured',
    vid: '1209',
    pid: '0001',
    serial: U5_SERIAL,
    serialNumber: U5_SERIAL,
    locator: `winusb://1209:0001/${U5_SERIAL}`,
    present: true,
    recognized: true,
    ...extra,
  };
}
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
});

function makeU5Adapter({ mode = 'normal', env = {}, probe: probeBinding, rawProbe: topRawProbe, ...options } = {}) {
  // debug-tool-service 的 adapterFactory 契约同时携带绑定探针对象（probe.rawProbe）与顶层 rawProbe。
  const adapterProbe = topRawProbe ?? probeBinding?.rawProbe ?? probeBinding ?? CMSIS_DAP_V2_PROBE_PROFILE;
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [SWD_FIXTURE],
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: adapterProbe,
    adapterSerial: U5_SERIAL,
    expectedSerial: U5_SERIAL,
    env: {
      ...process.env,
      FAKE_OPENOCD_MODE: mode,
      FAKE_OPENOCD_VERSION: 'v0.12.0-esp32-20240318',
      FAKE_SWD_LOG_SERIAL: U5_SERIAL,
      FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap.cfg',
      FAKE_SWD_EXPECT_TARGET: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
      FAKE_SWD_TARGET_NAME: DEBUG_OPENOCD_STM32U5_TARGET_NAME,
      FAKE_SWD_IDENTITY_REGISTER: DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
      FAKE_SWD_CHIP_IDCODE: '0x10036481',
      FAKE_SWD_OPTR: '0x000000aa',
      FAKE_SWD_UID: '0x01234567,0x89abcdef,0x01234567',
      ...env,
    },
    startupTimeoutMs: 5000,
    requestTimeoutMs: 1200,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 50,
    closeGraceMs: 300,
    killWaitMs: 2000,
    ...options,
  });
  adapters.add(adapter);
  return adapter;
}

test('TargetProfileRegistry：注册 arm-cortex-m 基类与 stm32u5a5（DBGMCU DEV_ID 0x481）', () => {
  const registry = createDefaultTargetProfileRegistry();
  const base = registry.get(TARGET_PROFILE_ARM_CORTEX_M);
  const u5 = registry.get(TARGET_PROFILE_STM32U5A5);
  assert.equal(base, ARM_CORTEX_M_TARGET_PROFILE);
  assert.equal(u5, STM32U5A5_TARGET_PROFILE);
  assert.equal(base.arch, 'arm-cortex-m');
  assert.equal(base.abstract, true);
  assert.equal(u5.arch, 'arm-cortex-m');
  assert.equal(u5.baseProfileRef, TARGET_PROFILE_ARM_CORTEX_M);
  assert.equal(u5.chip.model, 'STM32U5A5');
  assert.equal(u5.chip.dbgmcuDevId, 0x481);
  assert.equal(STM32U5A5_DBGMCU_DEV_ID, 0x481);
  assert.equal(STM32U5A5_DEV_ID, 0x481);
  assert.equal(STM32U5A5_DEV_ID_HEX, '0x481');
  assert.equal(Object.isFrozen(STM32U5A5_CHIP_IDENTITY), true);
  assert.equal(STM32U5A5_CHIP_IDENTITY.register, '0xe0044000');
  assert.equal(STM32U5A5_CHIP_IDENTITY.ids['0x481'], TARGET_PROFILE_STM32U5A5);
  assert.equal(u5.debugBackend.profile, DEBUG_OPENOCD_PROFILE_SWD);
  assert.equal(u5.debugBackend.transport, 'swd');
  assert.equal(u5.debugBackend.targetConfig, DEBUG_OPENOCD_STM32U5_TARGET_CONFIG);
  assert.equal(u5.debugBackend.targetName, DEBUG_OPENOCD_STM32U5_TARGET_NAME);
  assert.equal(u5.debugBackend.targetChip, DEBUG_OPENOCD_STM32U5_TARGET_CHIP);
  assert.deepEqual(u5.debugBackend.requiredProbeCapabilities, { swd: true });
  assert.deepEqual(u5.debugBackend.probeProfileRefs, ['cmsis-dap-v2-winusb']);
  assert.equal(u5.flash.pageSize, 0x2000);
  assert.equal(u5.flash.banks.length, 2);
  assert.equal(u5.flash.size, 0x400000);
  assert.equal(u5.flash.banks[0].start, 0x08000000);
  assert.equal(u5.flash.banks[0].end, 0x08200000);
  assert.equal(u5.flash.banks[1].start, 0x08200000);
  assert.equal(u5.flash.banks[1].end, 0x08400000);
  assert.equal(u5.flash.banks[0].size, 0x200000);
  assert.equal(u5.flash.banks[1].size, 0x200000);
  assert.equal(u5.flash.banks[0].pageCount, 256);
  assert.equal(u5.flash.banks[1].pageCount, 256);
  assert.deepEqual(u5.security.trustZone.accessDomains, STM32U5A5_ACCESS_DOMAINS);
  assert.equal(u5.security.rdp.levels.rdp2.debugAllowed, false);
  assert.equal(registry.resolve(TARGET_PROFILE_STM32U5A5).ok, true);
  assert.equal(registry.resolve(TARGET_PROFILE_ARM_CORTEX_M).ok, true);
  assert.equal(registry.get(TARGET_PROFILE_ESP32S3), ESP32S3_TARGET_PROFILE);
  assert.equal(registry.resolve('stm32f4x').ok, false);
  assert.equal(registry.resolve(null).error.details.reason, 'unknown-profile');
});

test('TargetProfileRegistry 反例：U5 错配架构/DEV_ID/基类/Flash/安全配置结构化拒绝', () => {
  const withBase = new TargetProfileRegistry([ARM_CORTEX_M_TARGET_PROFILE, STM32U5A5_TARGET_PROFILE]);
  assert.equal(withBase.get(TARGET_PROFILE_STM32U5A5), STM32U5A5_TARGET_PROFILE);
  assert.equal(withBase.get(TARGET_PROFILE_ARM_CORTEX_M), ARM_CORTEX_M_TARGET_PROFILE);
  const standalone = new TargetProfileRegistry([STM32U5A5_TARGET_PROFILE]);
  assert.equal(standalone.get(TARGET_PROFILE_STM32U5A5), STM32U5A5_TARGET_PROFILE);
  assert.throws(() => standalone.register(STM32U5A5_TARGET_PROFILE), (error) =>
    error.code === 'target/duplicate-profile' && error.reason === 'duplicate-profile');

  const badArch = { ...STM32U5A5_TARGET_PROFILE, profileRef: 'stm32u5a5-bad', arch: 'riscv' };
  assert.throws(() => new TargetProfileRegistry([badArch]), (error) =>
    error.code === 'target/unsupported-architecture' && error.reason === 'unsupported-architecture');
  const wrongArch = { ...STM32U5A5_TARGET_PROFILE, arch: 'xtensa' };
  assert.throws(() => new TargetProfileRegistry([wrongArch]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-base-architecture');
  const wrongDevId = {
    ...STM32U5A5_TARGET_PROFILE,
    chip: { ...STM32U5A5_TARGET_PROFILE.chip, dbgmcuDevId: 0x482, deviceId: 0x482 },
  };
  assert.throws(() => new TargetProfileRegistry([wrongDevId]), (error) =>
    error.code === 'target/device-id-mismatch' && error.reason === 'stm32u5a5-device-id-mismatch');
  const wrongBase = { ...STM32U5A5_TARGET_PROFILE, baseProfileRef: null };
  assert.throws(() => new TargetProfileRegistry([wrongBase]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-base-profile');
  const wrongFlash = {
    ...STM32U5A5_TARGET_PROFILE,
    flash: { ...STM32U5A5_TARGET_PROFILE.flash, pageSize: 0x1000, banks: [] },
  };
  assert.throws(() => new TargetProfileRegistry([wrongFlash]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-flash-config');
  const wrongSecurity = {
    ...STM32U5A5_TARGET_PROFILE,
    security: { trustZone: { accessDomains: [] }, rdp: { levels: {} } },
  };
  assert.throws(() => new TargetProfileRegistry([wrongSecurity]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-security-config');
  const wrongBackend = {
    ...STM32U5A5_TARGET_PROFILE,
    debugBackend: { ...STM32U5A5_TARGET_PROFILE.debugBackend, profile: 'esp32-jtag', transport: 'jtag' },
  };
  assert.throws(() => new TargetProfileRegistry([wrongBackend]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-debug-backend');
  const wrongIdentity = {
    ...STM32U5A5_TARGET_PROFILE,
    debugBackend: {
      ...STM32U5A5_TARGET_PROFILE.debugBackend,
      chipIdentity: { ...STM32U5A5_TARGET_PROFILE.debugBackend.chipIdentity, ids: { '0x482': 'stm32u5a5' } },
    },
  };
  assert.throws(() => new TargetProfileRegistry([wrongIdentity]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-chip-identity');
});

test('TargetProfileRegistry 身份：U5 deviceRef/UID/DEV_ID 与探针序列号解耦，ESP32 路径不变', () => {
  const parsed = parseTargetDeviceRef(`stm32u5a5:${U5_UID.toLowerCase()}`, STM32U5A5_TARGET_PROFILE);
  assert.deepEqual(parsed, { deviceId: `stm32u5a5:${U5_UID}`, serial: U5_UID });
  assert.equal(parseTargetDeviceRef(`stm32u5a5:${'A'.repeat(129)}`, STM32U5A5_TARGET_PROFILE), null);
  assert.equal(parseTargetDeviceRef('stm32u5a5:has space', STM32U5A5_TARGET_PROFILE), null);
  assert.equal(parseTargetDeviceRef(`esp32s3:${U5_SERIAL}`, STM32U5A5_TARGET_PROFILE), null);
  assert.equal(parseTargetDeviceRef('stm32u5a5:', STM32U5A5_TARGET_PROFILE), null);

  const ok = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${U5_UID}`,
    probe: { probeRef: `winusb:1209:0001:${U5_SERIAL}`, serial: U5_SERIAL },
    dbgmcuDevId: '0x481',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(ok.uid, U5_UID);
  assert.equal(ok.probeSerial, U5_SERIAL);
  assert.equal(ok.devId, 0x481);
  assert.equal(ok.devIdHex, '0x481');
  assert.equal(ok.deviceName, 'STM32U5A5');

  // 同一块板换探针：目标 UID/deviceId 不变，仅 probeSerial 变化。
  const otherProbe = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${U5_UID}`,
    probe: { probeRef: 'winusb:1209:0001:OTHER', serial: 'SN-OTHER-0001' },
  });
  assert.equal(otherProbe.ok, true);
  assert.equal(otherProbe.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(otherProbe.probeSerial, 'SN-OTHER-0001');
  // 同一探针换一块板：目标 UID 不同 -> deviceId 不同。
  const otherBoard = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${'A'.repeat(24)}`,
    probe: { probeRef: `winusb:1209:0001:${U5_SERIAL}`, serial: U5_SERIAL },
  });
  assert.equal(otherBoard.ok, true);
  assert.notEqual(otherBoard.deviceId, ok.deviceId);
  const incomplete = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${U5_UID}`,
    probe: { probeRef: 'winusb:1209:0001' },
  });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.error.code, 'target/identity-incomplete');
  const badRef = verifyStm32U5A5Identity({
    deviceRef: 'stm32u5a5:bad space',
    probe: { serial: U5_SERIAL },
  });
  assert.equal(badRef.ok, false);
  assert.equal(badRef.error.details.reason, 'target-identity-incomplete');
  const wrongDevice = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${U5_UID}`,
    probe: { serial: U5_SERIAL },
    observedDevId: '0x413',
  });
  assert.equal(wrongDevice.ok, false);
  assert.equal(wrongDevice.error.code, 'target/device-id-mismatch');
  assert.equal(wrongDevice.error.details.reason, 'stm32u5a5-device-id-mismatch');

  const mac = 'CC:68:C7:8D:B4:0C';
  assert.deepEqual(parseTargetDeviceRef(`esp32s3:${mac.toLowerCase()}`), {
    deviceId: `esp32s3:${mac}`,
    mac,
  });
  assert.equal(verifyEsp32S3Identity({
    deviceRef: `esp32s3:${mac}`,
    probe: { probeRef: 'usb-serial:COM7', mac },
  }).ok, true);
  assert.equal(verifyEsp32S3Identity({
    deviceRef: `esp32s3:${mac}`,
    probe: { probeRef: 'usb-serial:COM7', mac: 'AA:BB:CC:DD:EE:02' },
  }).ok, false);
});

test('STM32U5A5 访问策略：TrustZone/RDP/访问域严格 fail-closed 与结构化拒绝', () => {
  const rdp0 = validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure' });
  assert.equal(rdp0.ok, true);
  assert.equal(rdp0.value.rdpLevel, 'rdp0');
  assert.equal(rdp0.value.debugAllowed, true);
  assert.equal(rdp0.value.writeAllowed, true);
  assert.equal(validateStm32U5A5AccessPolicy({ operation: 'flash', rdp: 0, trustZone: false, accessDomain: 'secure' }).ok, true);
  assert.equal(validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 1, trustZone: false, accessDomain: 'secure' }).ok, true);

  // 空对象/缺字段/未知字段/拼写错误都必须拒绝，不得默认 rdp0/trustZone=false。
  const empty = validateStm32U5A5AccessPolicy({});
  assert.equal(empty.ok, false);
  assert.equal(empty.error.details.reason, 'operation-required');
  const typo = validateStm32U5A5AccessPolicy({
    operation: 'debug', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure', rdpLevle: 'rdp2',
  });
  assert.equal(typo.ok, false);
  assert.equal(typo.error.details.reason, 'access-policy-unknown-field');
  assert.equal(validateStm32U5A5AccessPolicy({ operation: 'debug', trustZone: false, accessDomain: 'secure' }).error.details.reason, 'rdp-level-required');
  assert.equal(validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 'rdp0', accessDomain: 'secure' }).error.details.reason, 'trustzone-state-required');
  assert.equal(validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 'rdp0', trustZone: false }).error.details.reason, 'access-domain-required');

  // RDP 编码：0xAA=rdp0，0xBB=rdp1，0xCC=rdp2（不能被当成 rdp1 放行），0xEE 非法。
  assert.equal(validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 0xaa, trustZone: false, accessDomain: 'secure' }).value.rdpLevel, 'rdp0');
  assert.equal(validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: '0xbb', trustZone: false, accessDomain: 'secure' }).value.rdpLevel, 'rdp1');
  const cc = validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 0xcc, trustZone: false, accessDomain: 'secure' });
  assert.equal(cc.ok, false);
  assert.equal(cc.error.details.reason, 'rdp2-blocked');
  const ee = validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 0xee, trustZone: false, accessDomain: 'secure' });
  assert.equal(ee.ok, false);
  assert.equal(ee.error.details.reason, 'rdp-level-invalid');

  const rdp1Write = validateStm32U5A5AccessPolicy({ operation: 'flash', rdpLevel: 'rdp1', trustZone: false, accessDomain: 'secure' });
  assert.equal(rdp1Write.ok, false);
  assert.equal(rdp1Write.error.code, 'target/access-denied');
  assert.equal(rdp1Write.error.details.reason, 'rdp1-write-blocked');
  // allowRdp1Regression 不能把普通 flash 写伪装成允许；必须使用显式 regression 操作。
  const rdp1RegressionOnFlash = validateStm32U5A5AccessPolicy({
    operation: 'flash', rdpLevel: 'rdp1', trustZone: false, accessDomain: 'secure', allowRdp1Regression: true,
  });
  assert.equal(rdp1RegressionOnFlash.ok, false);
  assert.equal(rdp1RegressionOnFlash.error.details.reason, 'rdp1-regression-operation-required');
  const rdp1Regression = validateStm32U5A5AccessPolicy({
    operation: 'regression', rdpLevel: 'rdp1', trustZone: false, accessDomain: 'secure', allowRdp1Regression: true,
  });
  assert.equal(rdp1Regression.ok, true);
  assert.equal(rdp1Regression.value.writeAllowed, false);
  assert.equal(rdp1Regression.value.flashWriteAllowed, false);
  assert.equal(rdp1Regression.value.rdp1RegressionAllowed, true);
  assert.equal(rdp1Regression.value.rdp1RegressionAuthorized, true);

  const rdp2 = validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 'rdp2', trustZone: false, accessDomain: 'secure' });
  assert.equal(rdp2.ok, false);
  assert.equal(rdp2.error.details.reason, 'rdp2-blocked');
  const invalidRdp = validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 'rdp9', trustZone: false, accessDomain: 'secure' });
  assert.equal(invalidRdp.ok, false);
  assert.equal(invalidRdp.error.code, 'target/invalid-access-policy');
  assert.equal(invalidRdp.error.details.reason, 'rdp-level-invalid');

  const tzSecure = validateStm32U5A5AccessPolicy({
    operation: 'debug', trustZone: true, accessDomain: 'secure', rdpLevel: 'rdp0',
  });
  assert.equal(tzSecure.ok, true);
  assert.equal(tzSecure.value.accessDomain, 'secure');
  const tzNonSecure = validateStm32U5A5AccessPolicy({
    operation: 'debug', trustZone: { enabled: true }, accessDomain: 'non-secure', rdpLevel: 'rdp0',
  });
  assert.equal(tzNonSecure.ok, true);
  assert.equal(tzNonSecure.value.accessDomain, 'non-secure');
  const tzMissingDomain = validateStm32U5A5AccessPolicy({ operation: 'debug', trustZone: true, rdpLevel: 'rdp0' });
  assert.equal(tzMissingDomain.ok, false);
  assert.equal(tzMissingDomain.error.details.reason, 'access-domain-required');
  const tzDisabledNs = validateStm32U5A5AccessPolicy({ operation: 'debug', trustZone: false, accessDomain: 'non-secure', rdpLevel: 'rdp0' });
  assert.equal(tzDisabledNs.ok, false);
  assert.equal(tzDisabledNs.error.details.reason, 'trustzone-not-enabled');
  const nsDisabled = validateStm32U5A5AccessPolicy({
    operation: 'debug', trustZone: true, accessDomain: 'non-secure', rdpLevel: 'rdp0', nonSecureEnabled: false,
  });
  assert.equal(nsDisabled.ok, false);
  assert.equal(nsDisabled.error.details.reason, 'non-secure-domain-disabled');
  const domainDenied = validateStm32U5A5AccessPolicy({
    operation: 'debug', trustZone: true, accessDomain: 'non-secure', rdpLevel: 'rdp0', allowedDomains: ['secure'],
  });
  assert.equal(domainDenied.ok, false);
  assert.equal(domainDenied.error.details.reason, 'access-domain-denied');
  const badDomain = validateStm32U5A5AccessPolicy({ operation: 'debug', trustZone: true, accessDomain: 'privileged', rdpLevel: 'rdp0' });
  assert.equal(badDomain.ok, false);
  assert.equal(badDomain.error.details.reason, 'access-domain-invalid');
  const badOp = validateStm32U5A5AccessPolicy({ operation: 'unlock', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure' });
  assert.equal(badOp.ok, false);
  assert.equal(badOp.error.details.reason, 'operation-invalid');
  const badDevId = validateStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure', dbgmcuDevId: '0x999' });
  assert.equal(badDevId.ok, false);
  assert.equal(badDevId.error.details.reason, 'stm32u5a5-device-id-mismatch');
  assert.equal(validateStm32U5A5AccessPolicy(null).error.details.reason, 'access-policy-invalid');
  assert.throws(() => assertStm32U5A5AccessPolicy({ operation: 'debug', rdpLevel: 'rdp2', trustZone: false, accessDomain: 'secure' }), (error) =>
    error.code === 'target/access-denied' && error.reason === 'rdp2-blocked');
});

test('STM32U5A5 Flash 布局：4 MiB 双 Bank（各 2 MiB）/8 KiB 页/256 页校验与结构化拒绝', () => {
  const bank0 = validateStm32U5A5FlashRange({ offset: '0x08000000', size: '0x2000' });
  assert.equal(bank0.ok, true);
  assert.equal(bank0.value.bank, 0);
  assert.equal(bank0.value.pageSize, 0x2000);
  assert.equal(bank0.value.pageCount, 1);
  assert.equal(bank0.value.firstPage, 0);
  const bank1 = validateStm32U5A5FlashRange({ offset: 0x08200000, size: 0x4000, bank: 'bank2' });
  assert.equal(bank1.ok, true);
  assert.equal(bank1.value.bank, 1);
  assert.equal(bank1.value.bankName, 'bank2');
  assert.equal(bank1.value.pageCount, 2);
  assert.equal(bank1.value.firstPage, 0);
  assert.equal(validateStm32U5A5FlashRange({ offset: '0x083fe000', size: '0x2000', bank: 'bank2' }).ok, true);

  const cases = [
    [{ offset: '0x081ff000', size: '0x2000' }, 'bank-boundary-crossed'],
    [{ offset: '0x08000000', size: '0x2000', bank: 1 }, 'bank-mismatch'],
    [{ offset: '0x08000000', size: '0x2000', pageSize: '0x1000' }, 'page-size-mismatch'],
    [{ offset: '0x08000100', size: '0x2000' }, 'page-alignment-invalid'],
    [{ offset: '0x08000000', size: '0x500000' }, 'flash-range-outside-flash'],
    [{ offset: '0x08400000', size: '0x2000' }, 'flash-range-outside-flash'],
    [{ offset: '0x20000000', size: '0x2000' }, 'flash-range-outside-flash'],
    [{ offset: '0x08000000', size: '0x2000', bank: 'bank9' }, 'bank-invalid'],
    [{ offset: '0x08000000', size: '0' }, 'flash-range-invalid'],
    [{ offset: 'bad', size: '0x2000' }, 'flash-range-invalid'],
    [{}, 'flash-range-invalid'],
  ];
  for (const [input, reason] of cases) {
    const checked = validateStm32U5A5FlashRange(input);
    assert.equal(checked.ok, false, JSON.stringify(input));
    assert.equal(checked.error.code, 'target/invalid-flash-range', JSON.stringify(input));
    assert.equal(checked.error.details.reason, reason, JSON.stringify(input));
  }
  assert.equal(validateStm32U5A5FlashRange(null).ok, false);
  assert.equal(validateStm32U5A5FlashRange({
    offset: '0x08000100', size: '0x100', mode: 'flash',
  }).ok, true);
  assert.throws(() => assertStm32U5A5FlashRange({ offset: '0x081ff000', size: '0x2000' }), (error) =>
    error.code === 'target/invalid-flash-range' && error.reason === 'bank-boundary-crossed');
});

test('Probe+TargetProfile 兼容性：CMSIS-DAP v2 可绑定 U5，ESP32-S3 探针不误放给 U5', () => {
  assert.equal(probeProfileSupportsTarget(CMSIS_DAP_V2_PROBE_PROFILE, STM32U5A5_TARGET_PROFILE), true);
  assert.equal(probeProfileSupportsTarget(ESP32S3_PROBE_PROFILE, STM32U5A5_TARGET_PROFILE), false);
  assert.equal(probeProfileSupportsTarget(ESP32S3_PROBE_PROFILE, ESP32S3_TARGET_PROFILE), true);
  assert.equal(probeProfileSupportsTarget(CMSIS_DAP_V2_PROBE_PROFILE, ESP32S3_TARGET_PROFILE), false);

  const mismatch = probeTargetCompatibilityProblem({
    probeRef: `usb-jtag:${'CC:68:C7:8D:B4:0C'}`,
    transport: 'usb-serial',
    protocol: 'esp-usb-jtag',
    capabilities: { serial: true, jtag: true },
    kind: 'usb-jtag',
    locator: `usb-jtag://303A:1001/${'CC:68:C7:8D:B4:0C'}`,
    serial: 'CC:68:C7:8D:B4:0C',
  }, STM32U5A5_TARGET_PROFILE);
  assert.equal(mismatch.code, 'device/unsupported');
  assert.equal(mismatch.reason, 'probe-target-mismatch');

  const descriptor = {
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { swd: true, jtag: true },
    capabilityVerification: 'verified',
    capabilitySource: 'measured',
    serial: U5_SERIAL,
  };
  assert.equal(probeTargetCompatibilityProblem(descriptor, STM32U5A5_TARGET_PROFILE), null);
  // 仅自报旧 capabilities（或从 profile 继承的协议允许能力）不能冒充设备已验证能力。
  const unverifiedLegacy = probeTargetCompatibilityProblem({
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    capabilities: { swd: true, jtag: true },
    serial: U5_SERIAL,
  }, STM32U5A5_TARGET_PROFILE);
  assert.equal(unverifiedLegacy.reason, 'probe-capability-missing');
  // SWD-only 假设备：U5 只需要 swd，缺失的 jtag 不得被当作能力冲突；声称未声明的能力才是冲突。
  const swdOnly = probeTargetCompatibilityProblem({
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { swd: true, jtag: false },
    capabilityVerification: 'verified',
    capabilitySource: 'dap-info',
    serial: U5_SERIAL,
  }, STM32U5A5_TARGET_PROFILE);
  assert.equal(swdOnly, null);
  const conflict = probeTargetCompatibilityProblem({
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { swd: true, jtag: false },
    capabilities: { swd: true, jtag: true },
    capabilityVerification: 'verified',
    capabilitySource: 'dap-info',
    serial: U5_SERIAL,
  }, STM32U5A5_TARGET_PROFILE);
  assert.equal(conflict.reason, 'probe-capability-conflict');
  const unknown = probeTargetCompatibilityProblem({ probeRef: 'probe-x' }, STM32U5A5_TARGET_PROFILE);
  assert.equal(unknown.reason, 'probe-profile-unknown');
  // 伪造 profileId + 错 transport/protocol/kind 必须拒绝；缺已验证能力的 U5 探针不得由 id 合成能力。
  const forged = probeTargetCompatibilityProblem({
    id: 'cmsis-dap-v2-winusb',
    transport: 'usb-serial',
    protocol: 'esp-usb-jtag',
    kind: 'usb-jtag',
    locator: `usb-jtag://303A:1001/${U5_SERIAL}`,
    serial: U5_SERIAL,
  }, STM32U5A5_TARGET_PROFILE);
  assert.equal(forged.reason, 'probe-profile-conflict');
  const noCaps = probeTargetCompatibilityProblem({
    id: 'cmsis-dap-v2-winusb',
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    serial: U5_SERIAL,
  }, STM32U5A5_TARGET_PROFILE);
  assert.equal(noCaps.reason, 'probe-capability-missing');
});

test('OpenOCD 适配器解绑：Probe+TargetProfile 动态组装参数与版本能力矩阵', () => {
  const binding = composeOpenOcdBinding({
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
  });
  assert.equal(binding.profile, DEBUG_OPENOCD_PROFILE_SWD);
  assert.equal(binding.transport, 'swd');
  assert.equal(binding.targetConfig, DEBUG_OPENOCD_STM32U5_TARGET_CONFIG);
  assert.equal(binding.targetName, DEBUG_OPENOCD_STM32U5_TARGET_NAME);
  assert.equal(binding.targetChip, DEBUG_OPENOCD_STM32U5_TARGET_CHIP);
  assert.equal(binding.interfaceConfig, 'interface/cmsis-dap.cfg');
  assert.equal(binding.targetProfileRef, TARGET_PROFILE_STM32U5A5);
  assert.equal(binding.probeProfileRef, 'cmsis-dap-v2-winusb');
  assert.deepEqual(binding.chipIdentity.ids, { '0x481': 'stm32u5a5' });
  assert.equal(binding.versionPolicy.source, 'capability-matrix');
  assert.equal(binding.versionPolicy.allowedVersions.includes(DEBUG_OPENOCD_EXPECTED_VERSION), true);
  assert.equal(binding.versionPolicy.allowedVersions.includes('v9.9.9-fake'), false);

  const args = buildOpenOcdArgs({
    scriptsDir: '/scripts',
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    adapterSerial: U5_SERIAL,
  });
  assert.deepEqual(args, [
    '-s', '/scripts',
    '-c', 'gdb_port disabled',
    '-c', 'telnet_port disabled',
    '-c', 'tcl_port 0',
    '-c', 'bindto 127.0.0.1',
    '-f', 'interface/cmsis-dap.cfg',
    '-c', `adapter serial ${U5_SERIAL}`,
    '-c', 'transport select swd',
    '-f', 'target/stm32u5x.cfg',
  ]);
  assert.deepEqual(buildOpenOcdArgs({
    scriptsDir: '/scripts',
    targetProfile: ESP32S3_TARGET_PROFILE,
    probe: ESP32S3_PROBE_PROFILE,
  }).slice(-2), ['-f', 'board/esp32s3-builtin.cfg']);
  assert.deepEqual(buildOpenOcdArgs({ scriptsDir: '/scripts' }).slice(-2), ['-f', 'board/esp32s3-builtin.cfg']);

  assert.throws(() => composeOpenOcdBinding({
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probe: ESP32S3_PROBE_PROFILE,
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-target-mismatch');
  assert.throws(() => composeOpenOcdBinding({
    targetProfile: ESP32S3_TARGET_PROFILE,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-target-mismatch');
  assert.throws(() => composeOpenOcdBinding({ targetProfile: TARGET_PROFILE_ARM_CORTEX_M }), (error) =>
    error.code === 'target/unsupported-profile' && error.reason === 'abstract-target-profile');
  assert.throws(() => composeOpenOcdBinding({ targetProfile: 'unknown-target' }), (error) =>
    error.code === 'target/unsupported-profile' && error.reason === 'unknown-profile');
  assert.throws(() => composeOpenOcdBinding({
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    profile: DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  }), (error) => error.code === 'device/unsupported' && error.reason === 'target-binding-conflict');
  assert.throws(() => buildOpenOcdArgs({
    scriptsDir: '/scripts',
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    targetConfig: 'target/other.cfg',
  }), (error) => error.reason === 'target-binding-conflict');

  const resolvedBinding = resolveOpenOcdBackendBinding({
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
  });
  assert.equal(resolvedBinding.ok, true);
  assert.equal(resolvedBinding.value.targetChip, 'stm32u5a5');
  const rejectedBinding = resolveOpenOcdBackendBinding({ targetProfile: 'unknown-target' });
  assert.equal(rejectedBinding.ok, false);
  assert.equal(rejectedBinding.code, 'target/unsupported-profile');

  const espPolicy = resolveOpenOcdVersionPolicy({ profile: DEBUG_OPENOCD_PROFILE_ESP32_JTAG });
  assert.deepEqual(espPolicy.allowedVersions, [DEBUG_OPENOCD_EXPECTED_VERSION]);
  assert.equal(openOcdVersionAllowed(espPolicy, 'v0.12.0'), false, 'ESP32 版本固定不能被全局解除');
  const u5Policy = resolveOpenOcdVersionPolicy({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: 'stm32u5a5',
  });
  assert.equal(openOcdVersionAllowed(u5Policy, 'v9.9.9-fake'), false);
  assert.equal(openOcdVersionAllowed(u5Policy, DEBUG_OPENOCD_EXPECTED_VERSION), true);
  assert.throws(() => resolveOpenOcdVersionPolicy({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: 'customchip',
  }), (error) => error.code === 'device/unsupported' && error.reason === 'openocd-target-unsupported');
  // 显式版本参数只能收窄矩阵内已有版本，不能越过能力矩阵放开任意版本。
  assert.throws(() => resolveOpenOcdVersionPolicy({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: 'stm32u5a5',
    expectedVersion: 'v9.9.9-override',
  }), (error) => error.code === 'device/unsupported' && error.reason === 'openocd-version-not-allowed');
  assert.throws(() => resolveOpenOcdVersionPolicy({
    profile: DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
    expectedVersions: ['v0.12.0'],
  }), (error) => error.code === 'device/unsupported' && error.reason === 'openocd-version-not-allowed');
  const narrowed = resolveOpenOcdVersionPolicy({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: 'stm32u5a5',
    expectedVersion: 'v0.12.0',
  });
  assert.deepEqual(narrowed.allowedVersions, ['v0.12.0']);
  assert.equal(narrowed.source, 'explicit-within-matrix');
  assert.equal(Object.isFrozen(DEBUG_OPENOCD_VERSION_MATRIX), true);
  assert.deepEqual(
    DEBUG_OPENOCD_VERSION_MATRIX[DEBUG_OPENOCD_PROFILE_SWD].targets.stm32u5a5.allowedVersions,
    u5Policy.allowedVersions,
  );
  assert.equal(Object.isFrozen(DEBUG_OPENOCD_CAPABILITY_MATRIX), true);
  assert.equal(DEBUG_OPENOCD_CAPABILITY_MATRIX[DEBUG_OPENOCD_PROFILE_ESP32_JTAG].targets.esp32s3.allowedVersions.length, 1);
  assert.equal(resolveOpenOcdChipIdentity({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: 'stm32u5a5',
  }).ids['0x481'], 'stm32u5a5');
  assert.deepEqual(DEBUG_OPENOCD_STM32U5_CHIP_IDENTITY.ids, { '0x481': 'stm32u5a5' });
});

test('U5 调试后端能力声明与 OpenOCD 假进程打开：动态目标/身份/版本约束/结构化拒绝', async () => {
  assert.equal(DEBUG_BACKEND_CAPABILITIES.openocd.targetProfiles.includes('stm32u5a5'), true);
  assert.equal(Object.isFrozen(DEBUG_BACKEND_CAPABILITIES), true);

  const backend = createOpenOcdDebugBackendAdapter({
    command: process.execPath,
    prefixArgs: [SWD_FIXTURE],
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    adapterSerial: U5_SERIAL,
    expectedSerial: U5_SERIAL,
    env: {
      ...process.env,
      FAKE_OPENOCD_MODE: 'normal',
      FAKE_OPENOCD_VERSION: 'v0.12.0-esp32-20240318',
      FAKE_SWD_LOG_SERIAL: U5_SERIAL,
      FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap.cfg',
      FAKE_SWD_EXPECT_TARGET: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
      FAKE_SWD_TARGET_NAME: DEBUG_OPENOCD_STM32U5_TARGET_NAME,
      FAKE_SWD_IDENTITY_REGISTER: DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
      FAKE_SWD_CHIP_IDCODE: '0x10036481',
    },
    startupTimeoutMs: 5000,
    requestTimeoutMs: 1200,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 50,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(backend);
  assert.equal(backend.id, 'openocd');
  assert.equal(backend.capabilities.profile, DEBUG_OPENOCD_PROFILE_SWD);
  assert.equal(backend.capabilities.transport, 'swd');
  assert.equal(backend.capabilities.targetChip, 'stm32u5a5');
  assert.equal(backend.capabilities.targetProfileRef, 'stm32u5a5');
  assert.equal(backend.capabilities.probeProfileRef, 'cmsis-dap-v2-winusb');
  assert.equal(backend.capabilities.targetConfig, DEBUG_OPENOCD_STM32U5_TARGET_CONFIG);
  assert.deepEqual(backend.capabilities.methods, DEBUG_OPENOCD_METHODS);
  assert.equal(backend.capabilities.supportedToolVersions.includes(DEBUG_OPENOCD_EXPECTED_VERSION), true);
  const unsupported = await backend.request({ method: 'arbitrary-command' });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error.code, 'device/unsupported');
  assert.equal(unsupported.error.details.reason, 'backend-unsupported-capability');

  const session = createDebugSession({
    sessionId: 'u5-session',
    projectKey: 'project-u5',
    deviceId: 'pending-u5',
    source: 'openocd',
    adapter: backend,
    now: () => 1000,
  });
  const opened = await session.execute({ method: 'open', operationId: 'op-u5-open', timeoutMs: 5000 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.chip, 'stm32u5a5');
  assert.equal(opened.value.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(opened.value.targetDeviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(opened.value.probeSerial, U5_SERIAL);
  assert.equal(opened.value.identity.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(opened.value.identity.uid, U5_UID);
  assert.equal(opened.value.identity.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(opened.value.identity.deviceId === `stm32u5a5:${U5_UID}`, true);
  assert.equal(opened.value.identity.register, '0xe0044000');
  assert.equal(opened.value.identity.chip, 'stm32u5a5');
  assert.equal(opened.value.securityState.rdpLevel, 'rdp0');
  assert.equal(opened.value.securityState.trustZone, false);
  assert.equal(opened.value.securityState.accessDomain, 'secure');
  assert.equal(opened.value.target, 'stm32u5x.cpu');
  assert.equal(opened.value.targets.includes('stm32u5x.cpu'), true);
  const state = await session.execute({ method: 'state', operationId: 'op-u5-state', timeoutMs: 2000 });
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.value.cores.length, 1);
  assert.equal(state.value.cores[0].target, 'stm32u5x.cpu');
  const closed = await backend.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));

  const mismatchBackend = createOpenOcdDebugBackendAdapter({
    command: process.execPath,
    prefixArgs: [SWD_FIXTURE],
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    adapterSerial: U5_SERIAL,
    expectedSerial: U5_SERIAL,
    env: {
      ...process.env,
      FAKE_OPENOCD_MODE: 'normal',
      FAKE_OPENOCD_VERSION: 'v9.9.9-fake',
      FAKE_SWD_LOG_SERIAL: U5_SERIAL,
      FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap.cfg',
      FAKE_SWD_EXPECT_TARGET: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
      FAKE_SWD_TARGET_NAME: DEBUG_OPENOCD_STM32U5_TARGET_NAME,
      FAKE_SWD_IDENTITY_REGISTER: DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
      FAKE_SWD_CHIP_IDCODE: '0x10036481',
    },
    startupTimeoutMs: 5000,
    requestTimeoutMs: 1200,
    connectTimeoutMs: 1000,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(mismatchBackend);
  const versionMismatch = await mismatchBackend.request({ method: 'open', operationId: 'op-u5-version' });
  assert.equal(versionMismatch.ok, false);
  assert.equal(versionMismatch.error.code, 'device/unsupported');
  assert.equal(versionMismatch.error.details.reason, 'tool-version-mismatch');
  assert.equal(versionMismatch.error.details.actual, 'v9.9.9-fake');
  assert.equal(versionMismatch.error.details.expectedVersions.includes(DEBUG_OPENOCD_EXPECTED_VERSION), true);
  await mismatchBackend.close();

  assert.throws(() => createOpenOcdAdapter({
    command: process.execPath,
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    accessPolicy: { operation: 'debug', rdpLevel: 'rdp2', trustZone: false, accessDomain: 'secure' },
  }), (error) => error.code === 'target/access-denied' && error.reason === 'rdp2-blocked');
  assert.throws(() => createOpenOcdAdapter({
    command: process.execPath,
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    accessPolicy: { operation: 'debug', rdpLevel: 'rdp0', trustZone: true },
  }), (error) => error.code === 'target/invalid-access-policy' && error.reason === 'access-domain-required');
  assert.throws(() => createOpenOcdAdapter({
    command: process.execPath,
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: ESP32S3_PROBE_PROFILE,
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-target-mismatch');

  const fakeAdapter = createDebugBackendAdapter({
    id: 'openocd',
    adapter: { request: async () => ({ ok: true }), close: async () => ({ ok: true }) },
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
  });
  assert.equal(fakeAdapter.capabilities.targetProfileRef, 'stm32u5a5');
  assert.equal(fakeAdapter.capabilities.transport, 'swd');
});

test('生产 debug_session.open 入口：注入 CMSIS-DAP 假枚举与 SWD 假 OpenOCD 打开 U5，错误探针零驱动拒绝', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-service-open-'));
  let disposeTools = null;
  t.after(async () => {
    await disposeTools?.();
    rmSync(home, { recursive: true, force: true });
  });
  const u5Probe = {
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    id: CMSIS_DAP_V2_PROBE_PROFILE.id,
    kind: 'winusb',
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { swd: true, jtag: true },
    capabilityVerification: 'verified',
    capabilitySource: 'measured',
    vid: '1209',
    pid: '0001',
    serial: U5_SERIAL,
    serialNumber: U5_SERIAL,
    locator: `winusb://1209:0001/${U5_SERIAL}`,
    present: true,
    recognized: true,
    rawDescriptorMarker: 'u5-raw-descriptor-1',
  };
  let created = 0;
  const devices = createDeviceService({ now: () => 1000 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: null,
    audit: null,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => 1000,
    enumerateProbes: async () => [u5Probe],
    adapterFactory: (options) => {
      created += 1;
      assert.equal(options.targetProfile.profileRef, TARGET_PROFILE_STM32U5A5);
      assert.equal(options.probeProfile.id, CMSIS_DAP_V2_PROBE_PROFILE.id);
      // adapterFactory 包装不得丢顶层 rawProbe：原始描述符字段必须原样到达适配器。
      assert.equal(options.rawProbe?.rawDescriptorMarker, 'u5-raw-descriptor-1');
      assert.equal(options.probe?.rawProbe?.rawDescriptorMarker, 'u5-raw-descriptor-1');
      assert.equal(options.probe?.probeRef, u5Probe.probeRef);
      return makeU5Adapter();
    },
    requestTimeoutMs: 1200,
    closeTimeoutMs: 1000,
  });
  disposeTools = () => debugTools.dispose();
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const call = (params) => harness.dispatcher.dispatchDebug(
    {
      action: 'debug.session',
      params: { projectKey: 'project-u5', ...params },
      client: { kind: 'mcp', pid: 1 },
    },
    { token },
  );

  const wrongProbe = await call({
    action: 'open',
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: `usb-jtag:${'CC:68:C7:8D:B4:0C'}`,
    profileRef: TARGET_PROFILE_STM32U5A5,
    requestId: 'u5-wrong-probe',
  });
  assert.equal(wrongProbe.ok, false, JSON.stringify(wrongProbe));
  assert.equal(wrongProbe.error.code, 'permission_denied');
  assert.equal(wrongProbe.error.details.reason, 'probe-ref-not-found');
  assert.equal(created, 0, '探针不属于 U5 受控枚举时不得构造适配器');

  const opened = await call({
    action: 'open',
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: u5Probe.probeRef,
    profileRef: TARGET_PROFILE_STM32U5A5,
    requestId: 'u5-open-1',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(created, 1);
  assert.equal(opened.value.target.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(opened.value.target.serial, U5_UID);
  assert.equal(opened.value.target.uid, U5_UID);
  assert.equal(opened.value.probe.serial, U5_SERIAL);
  assert.equal(opened.value.target.targets.includes(DEBUG_OPENOCD_STM32U5_TARGET_NAME), true);
  const sessionId = opened.value.session.sessionId;
  const generation = opened.value.session.generation;
  const state = await call({ action: 'state', devSessionId: sessionId, generation });
  assert.equal(state.ok, true, JSON.stringify(state));
  const closed = await call({ action: 'close', devSessionId: sessionId, generation });
  assert.equal(closed.ok, true, JSON.stringify(closed));
});

test('ESP32-S3 既有路径回归：默认 profile/设备身份/params 与旧版全局行为保持一致', async () => {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [ESP_FIXTURE],
    scriptsDir: process.cwd(),
    env: {
      ...process.env,
      FAKE_OPENOCD_MODE: 'normal',
      FAKE_OPENOCD_VERSION: 'v0.12.0',
    },
    startupTimeoutMs: 5000,
    requestTimeoutMs: 1200,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 50,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(adapter);
  const failed = await adapter.request({ method: 'open', operationId: 'op-esp-version' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'device/unsupported');
  assert.equal(failed.error.details.reason, 'tool-version-mismatch');
  assert.deepEqual(failed.error.details.expectedVersions, [DEBUG_OPENOCD_EXPECTED_VERSION]);
  await adapter.close();

  const okAdapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [ESP_FIXTURE],
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_ESP32S3,
    probe: ESP32S3_PROBE_PROFILE,
    env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
    startupTimeoutMs: 5000,
    requestTimeoutMs: 1200,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 50,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(okAdapter);
  const opened = await okAdapter.request({ method: 'open', operationId: 'op-esp-open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.chip, 'esp32s3');
  assert.equal(opened.value.deviceId, `esp32s3:${'CC:68:C7:8D:B4:0C'}`);
  await okAdapter.close();
});


const CMSIS_GUID = 'a5dcbf10-6530-11d2-901f-00c04fb951ed';
const CMSIS_WINUSB_PATH = `\\\\?\\usb#vid_1209&pid_0001&mi_00#7&1b84eadd&0&0000#{${CMSIS_GUID}}`;
const CMSIS_RAW_DEVICE = Object.freeze({
  path: CMSIS_WINUSB_PATH,
  serialNumber: U5_SERIAL,
  serialSource: 'usb-device-descriptor',
  serialStable: true,
  speed: 3,
  maxPacketSize: 512,
  dapInfo: { caps: 0x03 },
});

function makeMinimalElf(machine) {
  const buffer = Buffer.alloc(52);
  buffer.writeUInt32BE(0x7f454c46, 0);
  buffer[4] = 1; // ELF32
  buffer[5] = 1; // little endian
  buffer.writeUInt16LE(machine, 18);
  buffer.writeUInt32LE(0x08000000, 24);
  buffer.writeUInt32LE(52, 28); // phoff
  buffer.writeUInt32LE(0, 32); // shoff
  buffer.writeUInt16LE(52, 40); // ehsize
  buffer.writeUInt16LE(0, 46); // shentsize
  buffer.writeUInt16LE(0, 48); // shnum
  buffer.writeUInt16LE(0, 50);
  return buffer;
}

function serviceCall(harness, token, toolAction, params = {}) {
  return harness.dispatcher.dispatchDebug({
    action: toolAction,
    params: { projectKey: 'project-u5', ...params },
    client: { kind: 'mcp', pid: 1 },
  }, { token });
}

test('P0-1 生产默认枚举：注入受信 CMSIS-DAP v2 provider 后无需 enumerateProbes 即可枚举 U5，并走默认适配器分支打开', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-default-provider-'));
  let disposeTools = null;
  t.after(async () => {
    await disposeTools?.();
    rmSync(home, { recursive: true, force: true });
  });
  const provider = createCmsisDapV2Provider({ readDevices: async () => [CMSIS_RAW_DEVICE] });
  const env = {
    ...process.env,
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: home,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  if (process.platform !== 'win32') {
    mkdirSync(join(home, 'bin'), { recursive: true });
    mkdirSync(join(home, 'share', 'openocd', 'scripts'), { recursive: true });
    const toolPath = join(home, 'bin', 'openocd');
    copyFileSync(SWD_FIXTURE, toolPath);
    chmodSync(toolPath, 0o755);
    env.SKYLIGHT_OPENOCD_PATH = toolPath;
    env.SKYLIGHT_OPENOCD_SCRIPTS = join(home, 'share', 'openocd', 'scripts');
  }
  Object.assign(env, {
    FAKE_OPENOCD_MODE: 'normal',
    FAKE_OPENOCD_VERSION: 'v0.12.0-esp32-20240318',
    FAKE_SWD_LOG_SERIAL: U5_SERIAL,
    FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap.cfg',
    FAKE_SWD_EXPECT_TARGET: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
    FAKE_SWD_TARGET_NAME: DEBUG_OPENOCD_STM32U5_TARGET_NAME,
    FAKE_SWD_IDENTITY_REGISTER: DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
    FAKE_SWD_CHIP_IDCODE: '0x10036481',
    FAKE_SWD_OPTR: '0x000000aa',
    FAKE_SWD_UID: '0x01234567,0x89abcdef,0x01234567',
  });
  const devices = createDeviceService({ now: () => 1000 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: null,
    audit: null,
    env,
    now: () => 1000,
    cmsisDapV2Provider: provider,
    listSerialPorts: async () => [],
    requestTimeoutMs: 1500,
    closeTimeoutMs: 1000,
  });
  disposeTools = () => debugTools.dispose();
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const probed = await serviceCall(harness, token, 'debug.session', { action: 'probes' });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.value.probes.length, 1);
  assert.equal(probed.value.probes[0].probeRef, `winusb:1209:0001:${U5_SERIAL}`);
  assert.equal(probed.value.probes[0].verifiedCapabilities.swd, true);
  assert.equal(probed.value.probes[0].capabilityVerification, 'verified');
  assert.equal(probed.value.probes[0].capabilitySource, 'dap-info');
  assert.equal(probed.value.enumeration.errors.length, 0);
  if (process.platform === 'win32') return;
  const opened = await serviceCall(harness, token, 'debug.session', {
    action: 'open',
    requestId: 'u5-default-open',
    profileRef: TARGET_PROFILE_STM32U5A5,
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.target.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(opened.value.target.uid, U5_UID);
  assert.equal(opened.value.probe.serial, U5_SERIAL);
  const capabilities = await serviceCall(harness, token, 'debug.session', {
    action: 'capabilities', devSessionId: opened.value.session.sessionId,
  });
  assert.equal(capabilities.ok, true, JSON.stringify(capabilities));
  assert.match(capabilities.value.dimensions.hardware.detail, /STM32U5A5/);
  assert.equal(capabilities.value.cores[0].readRanges.some((range) => range.label === 'flash' && range.start === '0x8000000' && range.end === '0x8400000'), true);
  assert.deepEqual(capabilities.value.cores[0].faultRegisters, ['cfsr', 'hfsr', 'mmfar', 'bfar', 'dfsr', 'sfsr', 'sfar']);
  const closed = await serviceCall(harness, token, 'debug.session', {
    action: 'close', devSessionId: opened.value.session.sessionId, generation: opened.value.session.generation,
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
});

test('P0-2 生产路径拒绝跨探针/跨目标：ESP32 探针打开 U5 在适配器创建前结构化拒绝，静态 profile 不得掩盖实际探针', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-cross-probe-'));
  let disposeTools = null;
  t.after(async () => {
    await disposeTools?.();
    rmSync(home, { recursive: true, force: true });
  });
  const espProbe = {
    probeRef: 'usb-serial:COM9',
    id: ESP32S3_PROBE_PROFILE.id,
    kind: 'usb-serial-function',
    transport: 'usb-serial',
    protocol: 'esp-usb-jtag',
    capabilities: { ...ESP32S3_PROBE_PROFILE.capabilities },
    locator: 'usb-serial:COM9',
    serial: 'CC:68:C7:8D:B4:0C',
    serialNumber: 'CC:68:C7:8D:B4:0C',
    mac: 'CC:68:C7:8D:B4:0C',
    present: true,
    recognized: true,
  };
  let created = 0;
  const devices = createDeviceService({ now: () => 1000 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: null,
    audit: null,
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    now: () => 1000,
    enumerateProbes: async () => [espProbe],
    adapterFactory: () => { created += 1; return makeU5Adapter(); },
    requestTimeoutMs: 1200,
    closeTimeoutMs: 1000,
  });
  disposeTools = () => debugTools.dispose();
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const failed = await serviceCall(harness, token, 'debug.session', {
    action: 'open',
    requestId: 'u5-cross-probe-open',
    profileRef: TARGET_PROFILE_STM32U5A5,
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: espProbe.probeRef,
  });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.error.code, 'device/unsupported');
  assert.equal(failed.error.details.reason, 'probe-target-mismatch');
  assert.equal(created, 0);

  const rawEspNoCaps = {
    id: 'cmsis-dap-v2-winusb',
    transport: 'usb-serial',
    protocol: 'esp-usb-jtag',
    kind: 'usb-jtag',
    locator: `usb-jtag://303A:1001/${U5_SERIAL}`,
    serial: U5_SERIAL,
  };
  assert.throws(() => composeOpenOcdBinding({
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probe: rawEspNoCaps,
    probeProfile: CMSIS_DAP_V2_PROBE_PROFILE,
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-profile-conflict');
  assert.throws(() => composeOpenOcdBinding({
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probeProfile: CMSIS_DAP_V2_PROBE_PROFILE,
    interfaceConfig: 'interface/other.cfg',
  }), (error) => error.reason === 'target-binding-conflict');
  assert.throws(() => composeOpenOcdBinding({
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probeProfile: CMSIS_DAP_V2_PROBE_PROFILE,
    chipIdentity: { register: '0xe0044000', mask: '0xfff', ids: { '0x482': 'stm32u5a5' } },
  }), (error) => error.reason === 'target-binding-conflict');
});

test('P1-2 生产适配器默认 U5 open：读取 OPTR/UID 并强制 RDP/TZ fail-closed，策略与硬件不一致拒绝', async () => {
  const cases = [
    [{ FAKE_SWD_OPTR: '0x000000cc' }, 'target/access-denied', 'rdp2-blocked'],
    [{ FAKE_SWD_OPTR: '0x800000aa' }, 'target/invalid-access-policy', 'access-domain-required'],
    [{ FAKE_SWD_OPTR: '0x000000bb' }, null, null],
    [{ FAKE_SWD_OPTR: '0x000000aa', FAKE_SWD_UID: '0x00000000,0x00000000,0x00000000' }, 'device/unverified', 'target-uid-invalid'],
    [{ FAKE_OPENOCD_MODE: 'security-state-read-fail' }, 'device/unverified', 'security-state-read-failed'],
    [{ FAKE_OPENOCD_MODE: 'uid-read-fail' }, 'device/unverified', 'target-uid-read-failed'],
  ];
  for (const [env, code, reason] of cases) {
    const adapter = makeU5Adapter({ env });
    const opened = await adapter.request({ method: 'open', operationId: `op-u5-${reason ?? 'rdp1'}` });
    if (code === null) {
      assert.equal(opened.ok, true, JSON.stringify(opened));
      assert.equal(opened.value.securityState.rdpLevel, 'rdp1');
      assert.equal(opened.value.securityState.trustZone, false);
      assert.equal(opened.value.deviceId, `stm32u5a5:${U5_UID}`);
    } else {
      assert.equal(opened.ok, false, JSON.stringify(opened));
      assert.equal(opened.error.code, code, JSON.stringify(opened));
      assert.equal(opened.error.details.reason, reason, JSON.stringify(opened));
    }
    await adapter.close();
  }
  const mismatch = makeU5Adapter({
    env: { FAKE_SWD_OPTR: '0x000000bb' },
    accessPolicy: { operation: 'debug', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure' },
  });
  const rejected = await mismatch.request({ method: 'open', operationId: 'op-u5-policy-mismatch' });
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.error.code, 'target/access-denied');
  assert.equal(rejected.error.details.reason, 'security-policy-hardware-mismatch');
  await mismatch.close();
});

test('P1-2/P2-1：缺 toolVersion 结构化诊断；命令/序列号/目标名注入字段被拒', async () => {
  const adapter = makeU5Adapter({ env: { FAKE_OPENOCD_VERSION: '' } });
  const missingVersion = await adapter.request({ method: 'open', operationId: 'op-u5-no-version' });
  assert.equal(missingVersion.ok, false, JSON.stringify(missingVersion));
  assert.equal(missingVersion.error.code, 'device/unsupported');
  assert.equal(missingVersion.error.details.reason, 'tool-version-missing');
  await adapter.close();
  assert.throws(() => buildOpenOcdArgs({
    scriptsDir: '/scripts',
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    adapterSerial: 'SN-1; tcl',
  }), TypeError);
  assert.throws(() => buildOpenOcdArgs({
    scriptsDir: '/scripts',
    targetProfile: STM32U5A5_TARGET_PROFILE,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    adapterSerial: 'SN-1\nadapter speed 1',
  }), TypeError);
  assert.throws(() => tclScriptFor('reg pc\x1a'), TypeError);
  assert.throws(() => composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetName: 'bad;evil',
  }), TypeError);
});

test('P1-3 U5 inspect/capture：ARM 寄存器与 U5 内存范围生效；capture 默认 ARM 寄存器/栈范围', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-inspect-'));
  let disposeTools = null;
  t.after(async () => {
    await disposeTools?.();
    rmSync(home, { recursive: true, force: true });
  });
  const u5Probe = {
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    id: CMSIS_DAP_V2_PROBE_PROFILE.id,
    kind: 'winusb',
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { swd: true, jtag: true },
    capabilityVerification: 'verified',
    capabilitySource: 'measured',
    serial: U5_SERIAL,
    serialNumber: U5_SERIAL,
    locator: `winusb://1209:0001/${U5_SERIAL}`,
    present: true,
    recognized: true,
  };
  let adapter = null;
  const devices = createDeviceService({ now: () => 1000 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: null,
    audit: null,
    env: { ...process.env, SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    now: () => 1000,
    enumerateProbes: async () => [u5Probe],
    adapterFactory: () => { adapter = makeU5Adapter(); return adapter; },
    requestTimeoutMs: 1500,
    closeTimeoutMs: 1000,
  });
  disposeTools = () => debugTools.dispose();
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const opened = await serviceCall(harness, token, 'debug.session', {
    action: 'open', requestId: 'u5-inspect-open',
    profileRef: TARGET_PROFILE_STM32U5A5, deviceRef: `stm32u5a5:${U5_UID}`, probeRef: u5Probe.probeRef,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sessionId = opened.value.session.sessionId;
  const generation = opened.value.session.generation;
  const halted = await serviceCall(harness, token, 'debug.control', {
    action: 'halt', devSessionId: sessionId, generation, requestId: 'u5-halt-1',
  });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  const read = await serviceCall(harness, token, 'debug.inspect', {
    action: 'read', devSessionId: sessionId, generation,
    items: [
      { kind: 'registers', names: ['pc', 'lr', 'sp', 'psr', 'r0'] },
      { kind: 'memory', address: '0x20000000', length: 8 },
      { kind: 'memory', address: '0x08000000', length: 4 },
    ],
  });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.value.items[0].status, 'ok');
  assert.equal(read.value.items[0].values.pc, '0x08000000');
  assert.equal(read.value.items[1].status, 'ok');
  assert.equal(read.value.items[2].status, 'ok');
  const u5Profile = createDefaultTargetProfileRegistry().get('stm32u5a5');
  assert.equal(u5Profile.registerSchema.faultRegisters.every((name) => u5Profile.registerSchema.names.includes(name)), true,
    'ARM fault 寄存器必须包含在 registerSchema.names 中');
  const faultRead = await serviceCall(harness, token, 'debug.inspect', {
    action: 'read', devSessionId: sessionId, generation,
    items: [{ kind: 'fault' }],
  });
  assert.equal(faultRead.ok, true, JSON.stringify(faultRead));
  assert.equal(faultRead.value.items[0].status, 'ok', JSON.stringify(faultRead));
  assert.deepEqual(Object.keys(faultRead.value.items[0].values),
    ['cfsr', 'hfsr', 'mmfar', 'bfar', 'dfsr', 'sfsr', 'sfar']);
  assert.equal(faultRead.value.items[0].values.cfsr, '0x00000000');
  assert.equal(faultRead.value.items[0].values.hfsr, '0x40000000');
  const rejectedReg = await serviceCall(harness, token, 'debug.inspect', {
    action: 'read', devSessionId: sessionId, generation,
    items: [{ kind: 'registers', names: ['epc1'] }],
  });
  assert.equal(rejectedReg.ok, false, JSON.stringify(rejectedReg));
  assert.equal(rejectedReg.error.details.reason, 'register-unsupported');
  const rejectedMem = await serviceCall(harness, token, 'debug.inspect', {
    action: 'read', devSessionId: sessionId, generation,
    items: [{ kind: 'memory', address: '0x3fc88000', length: 4 }],
  });
  assert.equal(rejectedMem.ok, false, JSON.stringify(rejectedMem));
  assert.equal(rejectedMem.error.details.reason, 'unsafe-memory');

  const captured = await serviceCall(harness, token, 'debug.control', {
    action: 'capture', devSessionId: sessionId, generation, requestId: 'u5-capture-1',
    include: [
      { kind: 'registers', required: true },
      { kind: 'fault', required: true },
      { kind: 'memory', address: '0x20000000', length: 8, required: true },
      { kind: 'stack', depth: 4, required: false },
    ],
  });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  const snapshot = await serviceCall(harness, token, 'debug.inspect', {
    action: 'read', snapshotId: captured.value.snapshotId,
    items: [
      { kind: 'registers', names: ['pc', 'lr', 'sp'] },
      { kind: 'fault' },
      { kind: 'memory', address: '0x20000000', length: 8 },
    ],
  });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  assert.equal(snapshot.value.items[0].status, 'ok');
  assert.equal(snapshot.value.items[1].status, 'ok', JSON.stringify(snapshot.value.items[1]));
  assert.deepEqual(Object.keys(snapshot.value.items[1].values),
    ['cfsr', 'hfsr', 'mmfar', 'bfar', 'dfsr', 'sfsr', 'sfar']);
  assert.equal(snapshot.value.items[1].values.hfsr, '0x40000000');
  assert.equal(snapshot.value.items[2].status, 'ok');
  await serviceCall(harness, token, 'debug.session', {
    action: 'close', devSessionId: sessionId, generation,
  });
});

test('P1-4 ELF/Launch 路径：ARM ELF 与 U5 架构一致才接受，Xtensa ELF 对 U5 拒绝；flash 校验器接入 U5', async (t) => {
  assert.equal(parseElfBuffer(makeMinimalElf(40)).machineName, 'arm');
  assert.equal(parseElfBuffer(makeMinimalElf(94)).machineName, 'xtensa');
  assert.throws(() => parseElfBuffer(makeMinimalElf(62)), /只支持 Xtensa/);

  const home = mkdtempSync(join(tmpdir(), 'u5-elf-'));
  const armElf = join(home, 'u5-arm.elf');
  const xtensaElf = join(home, 'esp-xtensa.elf');
  writeFileSync(armElf, makeMinimalElf(40));
  writeFileSync(xtensaElf, makeMinimalElf(94));
  let disposeTools = null;
  t.after(async () => {
    await disposeTools?.();
    rmSync(home, { recursive: true, force: true });
  });
  const u5Probe = {
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    id: CMSIS_DAP_V2_PROBE_PROFILE.id,
    kind: 'winusb',
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { swd: true, jtag: true },
    capabilityVerification: 'verified',
    capabilitySource: 'measured',
    serial: U5_SERIAL,
    serialNumber: U5_SERIAL,
    locator: `winusb://1209:0001/${U5_SERIAL}`,
    present: true,
    recognized: true,
  };
  let adapterCreated = 0;
  const devices = createDeviceService({ now: () => 1000 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: null,
    audit: null,
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    now: () => 1000,
    elfs: { u5arm: armElf, espxt: xtensaElf },
    enumerateProbes: async () => [u5Probe],
    adapterFactory: () => { adapterCreated += 1; return makeU5Adapter(); },
    requestTimeoutMs: 1500,
    closeTimeoutMs: 1000,
  });
  disposeTools = () => debugTools.dispose();
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const wrongElf = await serviceCall(harness, token, 'debug.session', {
    action: 'open', requestId: 'u5-elf-wrong',
    profileRef: TARGET_PROFILE_STM32U5A5, deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: u5Probe.probeRef, elfRef: 'espxt',
  });
  assert.equal(wrongElf.ok, false, JSON.stringify(wrongElf));
  assert.equal(wrongElf.error.details.reason, 'elf-architecture-mismatch');
  assert.equal(adapterCreated, 0);
  const goodElf = await serviceCall(harness, token, 'debug.session', {
    action: 'open', requestId: 'u5-elf-good',
    profileRef: TARGET_PROFILE_STM32U5A5, deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: u5Probe.probeRef, elfRef: 'u5arm',
  });
  assert.equal(goodElf.ok, true, JSON.stringify(goodElf));
  assert.equal(goodElf.value.elf.machine, 'arm');
  await serviceCall(harness, token, 'debug.session', {
    action: 'close', devSessionId: goodElf.value.session.sessionId, generation: goodElf.value.session.generation,
  });
});

test('P1-4 U5 flash 后端：plan/erase 使用 4 MiB 双 Bank 校验与硬件 OPTR 安全策略', async () => {
  const firmware = Buffer.from('U5-FLASH-IMAGE');
  const files = { 'u5.bin': firmware };
  const fileSystem = {
    async stat(filePath) {
      if (!(filePath in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isFile: () => true, size: files[filePath].byteLength };
    },
    async readFile(filePath) {
      if (!(filePath in files)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return files[filePath];
    },
  };
  const makeBackend = ({ env = {}, fs = fileSystem, targetName = DEBUG_OPENOCD_STM32U5_TARGET_NAME, targetConfig = DEBUG_OPENOCD_STM32U5_TARGET_CONFIG, targetChip = TARGET_PROFILE_STM32U5A5 } = {}) => {
    const adapters = [];
    const backend = createOpenOcdFlashBackend({
      profile: DEBUG_OPENOCD_PROFILE_SWD,
      expectedSerial: U5_SERIAL,
      targetName,
      targetConfig,
      targetChip,
      chipIdentity: DEBUG_OPENOCD_STM32U5_CHIP_IDENTITY,
      fileSystem: fs,
      now: () => 1000,
      adapterFactory: (options) => {
        const adapter = createOpenOcdAdapter({
          ...options,
          command: process.execPath,
          prefixArgs: [SWD_FIXTURE],
          scriptsDir: process.cwd(),
          env: {
            ...process.env,
            FAKE_OPENOCD_MODE: 'normal',
            FAKE_OPENOCD_VERSION: 'v0.12.0-esp32-20240318',
            FAKE_SWD_LOG_SERIAL: U5_SERIAL,
            FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap.cfg',
            FAKE_SWD_EXPECT_TARGET: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
            FAKE_SWD_TARGET_NAME: DEBUG_OPENOCD_STM32U5_TARGET_NAME,
            FAKE_SWD_IDENTITY_REGISTER: DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
            FAKE_SWD_CHIP_IDCODE: '0x10036481',
            FAKE_SWD_OPTR: '0x000000aa',
            FAKE_SWD_UID: '0x01234567,0x89abcdef,0x01234567',
            ...env,
          },
          startupTimeoutMs: 5000,
          requestTimeoutMs: 1500,
          connectTimeoutMs: 1000,
          connectionLogSettleMs: 50,
          closeGraceMs: 300,
          killWaitMs: 2000,
        });
        adapters.push(adapter);
        return adapter;
      },
    });
    return { backend, adapters };
  };
  const allow = async (request, options) => {
    const finalResult = options.finalSubmit({ ok: true });
    return { ok: true, finalResult };
  };
  const plan = await makeBackend().backend.execute({
    action: 'plan', firmwarePath: 'u5.bin', offset: '0x08000000', expectedChip: 'stm32u5a5', verify: true,
  }, {});
  assert.equal(plan.ok, true, JSON.stringify(plan));
  const outside = await makeBackend().backend.execute({
    action: 'plan', firmwarePath: 'u5.bin', offset: '0x08400000', expectedChip: 'stm32u5a5', verify: true,
  }, {});
  assert.equal(outside.ok, false, JSON.stringify(outside));
  assert.equal(outside.error.details.reason, 'flash-range-outside-flash');
  const cross = await makeBackend().backend.execute({
    action: 'plan', firmwarePath: 'u5.bin', offset: '0x081ffff8', expectedChip: 'stm32u5a5', verify: true,
  }, {});
  assert.equal(cross.ok, false, JSON.stringify(cross));
  assert.equal(cross.error.details.reason, 'bank-boundary-crossed');
  const eraseBad = await makeBackend().backend.execute({
    action: 'erase', offset: '0x081ff000', size: '0x2000', expectedChip: 'stm32u5a5',
  }, { beforeHardware: allow });
  assert.equal(eraseBad.ok, false, JSON.stringify(eraseBad));
  assert.equal(eraseBad.error.details.reason, 'bank-boundary-crossed');
  const flashRdp1 = await makeBackend({ env: { FAKE_SWD_OPTR: '0x000000bb' } }).backend.execute({
    action: 'flash', firmwarePath: 'u5.bin', offset: '0x08200000', expectedChip: 'stm32u5a5', verify: true,
  }, { beforeHardware: allow });
  assert.equal(flashRdp1.ok, false, JSON.stringify(flashRdp1));
  assert.equal(flashRdp1.error.details.reason, 'rdp1-write-blocked');
  const flashed = await makeBackend().backend.execute({
    action: 'flash', firmwarePath: 'u5.bin', offset: '0x08200000', expectedChip: 'stm32u5a5', verify: true,
  }, { beforeHardware: allow });
  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.outcome, 'succeeded');
  assert.equal(flashed.verification, 'passed');
});

test('P1-5/P1-6 目标 UID 与探针解耦、claim 归一与跨板/跨探针占用、数字 serial 非 locator', async () => {
  const probeA = {
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    locator: `winusb://1209:0001/${U5_SERIAL}`,
    kind: 'winusb',
    serialNumber: U5_SERIAL.toLowerCase(),
  };
  const probeB = {
    probeRef: 'winusb:1209:0001:SN-U5-OTHER-0002',
    locator: 'winusb://1209:0001/SN-U5-OTHER-0002',
    kind: 'winusb',
    serialNumber: 'SN-U5-OTHER-0002',
  };
  const deviceId = `stm32u5a5:${U5_UID}`;
  const evidence = {
    targetDeviceId: deviceId,
    identity: { uid: U5_UID },
    mac: U5_SERIAL,
  };
  const store = createDeviceClaimStore({ now: () => 1000 });
  const claimed = await store.claimDevice({ projectKey: 'p', deviceId, probe: probeA, evidence, at: 10 });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(claimed.claim.endpoints[0].serialNumber, U5_SERIAL);
  const lower = await store.checkProbeIdentity({
    projectKey: 'p', deviceId: `stm32u5a5:${U5_UID.toLowerCase()}`, probe: probeA, at: 11,
  });
  assert.equal(lower.ok, true);
  assert.equal(lower.identityChanged, false);
  assert.equal((await store.get('p', `stm32u5a5:${U5_UID.toLowerCase()}`)).deviceId, deviceId);
  // 同一探针换板：新 UID 是不同目标对象，旧认领保持不动。
  const newBoardId = `stm32u5a5:${'B'.repeat(24)}`;
  const swapped = await store.checkProbeIdentity({
    projectKey: 'p', deviceId: newBoardId, probe: probeA, at: 12,
  });
  assert.equal(swapped.ok, false);
  assert.equal(swapped.identityChanged, true);
  assert.equal(swapped.newObject, true);
  assert.equal(swapped.previousDeviceId, deviceId);
  // 同一块板换探针：目标仍然同一 deviceId，不因探针变化产生新对象。
  const sameBoardOtherProbe = await store.checkProbeIdentity({
    projectKey: 'p', deviceId, probe: probeB, at: 13,
  });
  assert.equal(sameBoardOtherProbe.ok, true);
  assert.equal(sameBoardOtherProbe.identityChanged, false);
  const updated = await store.claimDevice({ projectKey: 'p', deviceId, probe: probeB, evidence, at: 14 });
  assert.equal(updated.ok, true);
  assert.equal(updated.claim.endpoints.some((item) => item.probeRef === probeB.probeRef), true);
  await assert.rejects(() => store.claimDevice({
    projectKey: 'p', deviceId, probe: probeA, evidence: { ...evidence, targetDeviceId: newBoardId }, at: 15,
  }), (error) => error.code === 'device/identity-changed');

  assert.notEqual(targetDeviceIdProblem('stm32u5a5:123456'), null);
  assert.notEqual(targetDeviceIdProblem('host:123456'), null);
  assert.equal(persistentTargetIdentity({ targetDeviceId: `stm32u5a5:${U5_UID.toLowerCase()}`, role: 'debug' }).objectKey, `serial:target:${deviceId}`);
  assert.notEqual(persistentTargetIdentity({ targetDeviceId: 'stm32u5a5:123456', role: 'debug' }).objectKey, 'serial:target:stm32u5a5:123456');
});

test('P2-3 TargetProfile 校验完整性：backend 固定 openocd、chipIdentity mask 与安全语义一致性', () => {
  assert.throws(() => new TargetProfileRegistry([{
    ...STM32U5A5_TARGET_PROFILE,
    debugBackend: { ...STM32U5A5_TARGET_PROFILE.debugBackend, backend: 'other' },
  }]), (error) => error.code === 'target/invalid-profile' && error.reason === 'invalid-debug-backend');
  assert.throws(() => new TargetProfileRegistry([{
    ...STM32U5A5_TARGET_PROFILE,
    debugBackend: {
      ...STM32U5A5_TARGET_PROFILE.debugBackend,
      chipIdentity: { ...STM32U5A5_TARGET_PROFILE.debugBackend.chipIdentity, mask: '0xff' },
    },
  }]), (error) => error.code === 'target/invalid-profile' && error.reason === 'invalid-chip-identity');
  assert.throws(() => new TargetProfileRegistry([{
    ...STM32U5A5_TARGET_PROFILE,
    security: {
      ...STM32U5A5_TARGET_PROFILE.security,
      rdp: {
        ...STM32U5A5_TARGET_PROFILE.security.rdp,
        levels: {
          ...STM32U5A5_TARGET_PROFILE.security.rdp.levels,
          rdp2: { level: 2, debugAllowed: true, flashWriteAllowed: false },
        },
      },
    },
  }]), (error) => error.code === 'target/invalid-profile' && error.reason === 'invalid-security-config');
});

test('P2-4 未知 profileRef 在 launch/attach 路径 fail-closed，不回退 ESP32 默认且零适配器', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-bad-profile-'));
  let disposeTools = null;
  t.after(async () => {
    await disposeTools?.();
    rmSync(home, { recursive: true, force: true });
  });
  let created = 0;
  const devices = createDeviceService({ now: () => 1000 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: null,
    audit: null,
    env: { ...process.env, SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    now: () => 1000,
    enumerateProbes: async () => [],
    adapterFactory: () => { created += 1; return makeU5Adapter(); },
    requestTimeoutMs: 1000,
    closeTimeoutMs: 1000,
  });
  disposeTools = () => debugTools.dispose();
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const failed = await serviceCall(harness, token, 'debug.session', {
    action: 'attach',
    requestId: 'u5-bad-profile-attach',
    profileRef: 'not-a-profile',
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    elfRef: 'u5arm',
  });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.error.details.reason, 'profile-unsupported', JSON.stringify(failed));
  assert.equal(created, 0);
});

function setupDefaultOpenOcdFixtureEnv(home, baseEnv = process.env) {
  const env = {
    ...baseEnv,
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: home,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  if (process.platform !== 'win32') {
    mkdirSync(join(home, 'bin'), { recursive: true });
    mkdirSync(join(home, 'share', 'openocd', 'scripts'), { recursive: true });
    const toolPath = join(home, 'bin', 'openocd');
    copyFileSync(SWD_FIXTURE, toolPath);
    chmodSync(toolPath, 0o755);
    env.SKYLIGHT_OPENOCD_PATH = toolPath;
    env.SKYLIGHT_OPENOCD_SCRIPTS = join(home, 'share', 'openocd', 'scripts');
  }
  Object.assign(env, u5FakeOpenOcdEnv());
  return env;
}

test('P0-1 生产默认组合 createHostServices：仅在 WinUSB PowerShell runner 边界注入假设备，默认枚举并默认适配器打开 U5', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-p01-hostservices-'));
  const env = setupDefaultOpenOcdFixtureEnv(home);
  let runnerCalls = 0;
  let adapterCreated = 0;
  let services = null;
  t.after(async () => {
    await services?.dispose?.();
    rmSync(home, { recursive: true, force: true });
  });
  services = createHostServices({
    env,
    dataDir: join(home, 'data'),
    logsDir: join(home, 'logs'),
    warn: () => {},
    platform: 'win32',
    now: () => 1000,
    debugCmsisDapV2Run: async (command, args, options) => {
      runnerCalls += 1;
      assert.match(String(command), /powershell/i, 'win32 默认 provider 应由 PowerShell runner 读取 WinUSB 描述符');
      assert.equal(args.includes('-EncodedCommand'), true);
      const filter = JSON.parse(options.env.SKYLIGHT_CMSIS_FILTER);
      assert.equal(filter.vidPidWhitelist.some((entry) => entry.vendorId === '1209' && entry.productId === '0001'), true);
      return { stdout: JSON.stringify([{ ...CMSIS_RAW_DEVICE, serial: U5_SERIAL }]), stderr: '' };
    },
    debugListSerialPorts: async () => [],
    debugPnpQuery: async () => [],
    // 只替换 OpenOCD 进程边界为离线假工具；provider/reader 仍由生产默认组合装配。
    debugAdapterFactory: (options) => {
      adapterCreated += 1;
      return makeU5Adapter({ ...options });
    },
  });
  // 不向 createDebugToolService 注入 provider/reader；仅由 createHostServices 生产默认组合装配。
  const ctx = {
    scope: { level: 'project', projectKey: 'project-u5' },
    identity: { actor: 'p0-1-host-services', kind: 'mcp' },
    client: { kind: 'mcp', pid: 1 },
    controlAuthorizer: createControlAuthorizer({ now: () => 1000 }),
  };
  const call = (action, params = {}) => services.debugTools.command({
    ctx,
    action: 'debug.session',
    params: { projectKey: 'project-u5', action, ...params },
  });
  const probed = await call('probes');
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(runnerCalls > 0, true, '默认 win32 provider 必须真实调用注入的 WinUSB 边界读取器');
  assert.equal(probed.value.enumeration.errors.length, 0, JSON.stringify(probed.value.enumeration.errors));
  const probe = probed.value.probes.find((entry) => entry.probeRef === `winusb:1209:0001:${U5_SERIAL}`);
  assert.ok(probe, `默认枚举应输出 U5 CMSIS-DAP v2 探针: ${JSON.stringify(probed.value.probes)}`);
  // 真实 WinUSB reader 尚未读取 DAP_Info：描述符必须显式 unverified/unknown，不得自动宣称 SWD+JTAG。
  assert.deepEqual(probe.verifiedCapabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.deepEqual(probe.capabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.equal(probe.capabilityVerification, 'unverified');
  assert.equal(probe.capabilitySource, null);
  const beforeOpenRunnerCalls = runnerCalls;
  const opened = await call('open', {
    requestId: 'p01-default-open',
    profileRef: TARGET_PROFILE_STM32U5A5,
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: probe.probeRef,
  });
  assert.equal(opened.ok, false, JSON.stringify(opened));
  assert.equal(opened.error.code, 'device/unsupported', JSON.stringify(opened));
  assert.equal(opened.error.details.reason, 'probe-capability-missing', JSON.stringify(opened));
  assert.equal(runnerCalls > beforeOpenRunnerCalls, true, 'open 预检仍应通过默认 provider 重新枚举确认物理身份');
  assert.equal(adapterCreated, 0, '缺少已验证能力时必须在构造适配器前 fail-closed');
});

test('P0-1 生产默认组合不可用：非 win32 且无 runner/provider 时默认枚举结构化拒绝 provider-missing，open 零驱动拒绝', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-p01-unavailable-'));
  let services = null;
  t.after(async () => {
    await services?.dispose?.();
    rmSync(home, { recursive: true, force: true });
  });
  services = createHostServices({
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    dataDir: join(home, 'data'),
    logsDir: join(home, 'logs'),
    warn: () => {},
    platform: 'linux',
    now: () => 1000,
    debugListSerialPorts: async () => [],
  });
  const ctx = {
    scope: { level: 'project', projectKey: 'project-u5' },
    identity: { actor: 'p0-1-unavailable', kind: 'mcp' },
    client: { kind: 'mcp', pid: 1 },
    controlAuthorizer: createControlAuthorizer({ now: () => 1000 }),
  };
  const call = (action, params = {}) => services.debugTools.command({
    ctx,
    action: 'debug.session',
    params: { projectKey: 'project-u5', action, ...params },
  });
  const probed = await call('probes');
  assert.equal(probed.ok, true, JSON.stringify(probed));
  const missing = probed.value.enumeration.errors.find((entry) => entry.code === 'probe/enumeration-unavailable'
    && entry.reason === 'winusb-enumeration-provider-missing');
  assert.ok(missing, JSON.stringify(probed.value.enumeration.errors));
  const opened = await call('open', {
    requestId: 'p01-unavailable-open',
    profileRef: TARGET_PROFILE_STM32U5A5,
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
  });
  assert.equal(opened.ok, false, JSON.stringify(opened));
  assert.equal(opened.error.code, 'permission_denied');
  assert.equal(opened.error.details.reason, 'probe-ref-not-found');
});

test('P0-1 生产默认组合 createMainHost：默认 createHostServices 透传边界 runner 即可枚举 U5，不注入 provider', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'u5-p01-mainhost-'));
  const home = join(root, 'home');
  const env = setupDefaultOpenOcdFixtureEnv(home);
  let runnerCalls = 0;
  const host = await createMainHost({
    directory: join(root, 'dir'),
    env,
    home,
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
    shellMode: 'never',
    migrate: async () => ({ skipped: true, warnings: [] }),
    launcherMigration: null,
    storageMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    spawnShell: () => assert.fail('--shell=never 不许起壳'),
    warn: () => {},
    debugServiceOptions: {
      platform: 'win32',
      debugCmsisDapV2Run: async () => {
        runnerCalls += 1;
        return { stdout: JSON.stringify([{ ...CMSIS_RAW_DEVICE, serial: U5_SERIAL }]), stderr: '' };
      },
      debugListSerialPorts: async () => [],
      debugPnpQuery: async () => [],
    },
  });
  t.after(async () => {
    await host.dispose?.();
    rmSync(root, { recursive: true, force: true });
  });
  if (host.state !== 'running' && /P5 migration maintenance/.test(String(host.acquireError?.message ?? ''))) {
    // WSL/无 koffi 环境无法取得 P5 维护内核锁；Windows 验收环境会继续执行完整断言。
    t.skip('P5 kernel maintenance lock (koffi) unavailable in this environment');
    return;
  }
  assert.equal(host.state, 'running', JSON.stringify(host.acquireError ?? null));
  const ctx = {
    scope: { level: 'project', projectKey: 'project-u5' },
    identity: { actor: 'p0-1-mainhost', kind: 'mcp' },
    client: { kind: 'mcp', pid: 1 },
    controlAuthorizer: createControlAuthorizer({ now: () => 1000 }),
  };
  const probed = await host.services.debugTools.command({
    ctx,
    action: 'debug.session',
    params: { projectKey: 'project-u5', action: 'probes' },
  });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(runnerCalls > 0, true);
  assert.equal(probed.value.probes.some((entry) => entry.probeRef === `winusb:1209:0001:${U5_SERIAL}`), true);
});

test('P1-2 安全策略补强：RDP 0.5 fail-closed 建模、Empty operation 拒绝、DEV_ID 别名全量一致', () => {
  assert.equal(rdpLevelFromFlashOptr(0xaa), 'rdp0');
  assert.equal(rdpLevelFromFlashOptr(0x55), 'rdp0.5');
  assert.equal(rdpLevelFromFlashOptr(0xbb), 'rdp1');
  assert.equal(rdpLevelFromFlashOptr(0xcc), 'rdp2');
  for (const operation of ['debug', 'flash', 'erase', 'regression']) {
    const half = validateStm32U5A5AccessPolicy({
      operation, rdpLevel: 0x55, trustZone: false, accessDomain: 'secure', allowRdp1Regression: operation === 'regression',
    });
    assert.equal(half.ok, false, `${operation} must reject RDP 0.5`);
    assert.equal(half.error.code, 'target/access-denied');
    assert.equal(half.error.details.reason, 'rdp0.5-blocked');
    assert.equal(half.value, undefined);
  }
  const emptyOperation = validateStm32U5A5AccessPolicy({
    operation: '', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure',
  });
  assert.equal(emptyOperation.ok, false);
  assert.equal(emptyOperation.error.code, 'target/invalid-access-policy');
  assert.equal(emptyOperation.error.details.reason, 'operation-invalid');
  const blankOperation = validateStm32U5A5AccessPolicy({
    operation: '   ', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure',
  });
  assert.equal(blankOperation.ok, false);
  assert.equal(blankOperation.error.details.reason, 'operation-invalid');
  const aliasConflict = validateStm32U5A5AccessPolicy({
    operation: 'debug', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure',
    dbgmcuDevId: '0x481', observedDevId: '0x482',
  });
  assert.equal(aliasConflict.ok, false);
  assert.equal(aliasConflict.error.code, 'target/device-id-mismatch');
  assert.equal(aliasConflict.error.details.reason, 'stm32u5a5-device-id-mismatch');
  const aliasBadLater = validateStm32U5A5AccessPolicy({
    operation: 'debug', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure',
    dbgmcuDevId: '0x481', chipDevId: '0x481', devId: '0x413', observedDevId: '0x481',
  });
  assert.equal(aliasBadLater.ok, false);
  assert.equal(aliasBadLater.error.details.reason, 'stm32u5a5-device-id-mismatch');
  const aliasConsistent = validateStm32U5A5AccessPolicy({
    operation: 'debug', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure',
    dbgmcuDevId: '0x481', chipDevId: 0x481, devId: '0x481', observedDevId: 0x481,
  });
  assert.equal(aliasConsistent.ok, true);
  const regressionWithoutFlag = validateStm32U5A5AccessPolicy({
    operation: 'regression', rdpLevel: 'rdp1', trustZone: false, accessDomain: 'secure',
  });
  assert.equal(regressionWithoutFlag.ok, false);
  assert.equal(regressionWithoutFlag.error.details.reason, 'rdp1-regression-not-authorized');
  const regressionWrongLevel = validateStm32U5A5AccessPolicy({
    operation: 'regression', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure', allowRdp1Regression: true,
  });
  assert.equal(regressionWrongLevel.ok, false);
  assert.equal(regressionWrongLevel.error.details.reason, 'rdp1-regression-not-authorized');
});

test('P1-2 适配器安全闭环：0x55 拒绝、UID 多词/地址回显拒绝、accessDomain 实际切换 AP、显式回归策略', async () => {
  const deniedCases = [
    [{ env: { FAKE_SWD_OPTR: '0x00000055' } }, 'target/access-denied', 'rdp0.5-blocked'],
    [{ env: { FAKE_OPENOCD_MODE: 'uid-extra-word' } }, 'device/unverified', 'target-uid-malformed'],
    [{ env: { FAKE_OPENOCD_MODE: 'uid-address-echo' } }, 'device/unverified', 'target-uid-malformed'],
  ];
  for (const [options, code, reason] of deniedCases) {
    const adapter = makeU5Adapter(options);
    const reply = await adapter.request({ method: 'open', operationId: `op-u5-${reason}` });
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(reply.error.code, code, JSON.stringify(reply));
    assert.equal(reply.error.details.reason, reason, JSON.stringify(reply));
    await adapter.close();
  }

  const nonSecure = makeU5Adapter({
    env: { FAKE_SWD_OPTR: '0x800000aa' },
    accessPolicy: { operation: 'debug', rdpLevel: 'rdp0', trustZone: true, accessDomain: 'non-secure' },
  });
  const nonSecureOpen = await nonSecure.request({ method: 'open', operationId: 'op-u5-ns' });
  assert.equal(nonSecureOpen.ok, true, JSON.stringify(nonSecureOpen));
  assert.equal(nonSecureOpen.value.securityState.accessDomain, 'non-secure');
  assert.equal(nonSecureOpen.value.securityState.accessPort, 1);
  assert.equal(nonSecureOpen.value.securityState.apSelectionCommand, 'dap apsel 1');
  assert.equal(nonSecureOpen.value.securityState.evidenceDigest.length, 64);
  assert.equal(nonSecureOpen.value.securityState.policy.accessDomain, 'non-secure');
  assert.equal(nonSecureOpen.value.securityState.rawEvidence.optr, '0x800000aa');
  await nonSecure.close();

  const secure = makeU5Adapter({
    env: { FAKE_SWD_OPTR: '0x800000aa' },
    accessPolicy: { operation: 'debug', rdpLevel: 'rdp0', trustZone: true, accessDomain: 'secure' },
  });
  const secureOpen = await secure.request({ method: 'open', operationId: 'op-u5-s' });
  assert.equal(secureOpen.ok, true, JSON.stringify(secureOpen));
  assert.equal(secureOpen.value.securityState.accessDomain, 'secure');
  assert.equal(secureOpen.value.securityState.accessPort, 0);
  assert.equal(secureOpen.value.securityState.apSelectionCommand, 'dap apsel 0');
  await secure.close();

  const apselFail = makeU5Adapter({
    mode: 'apsel-fail',
    env: { FAKE_SWD_OPTR: '0x800000aa' },
    accessPolicy: { operation: 'debug', rdpLevel: 'rdp0', trustZone: true, accessDomain: 'non-secure' },
  });
  const apselRejected = await apselFail.request({ method: 'open', operationId: 'op-u5-apsel-fail' });
  assert.equal(apselRejected.ok, false, JSON.stringify(apselRejected));
  assert.equal(apselRejected.error.code, 'device/unsupported');
  assert.equal(apselRejected.error.details.reason, 'access-domain-ap-select-failed');
  await apselFail.close();

  const regression = makeU5Adapter({
    env: { FAKE_SWD_OPTR: '0x000000bb' },
    accessPolicy: {
      operation: 'regression', rdpLevel: 'rdp1', trustZone: false, accessDomain: 'secure', allowRdp1Regression: true,
    },
  });
  const regressionOpen = await regression.request({ method: 'open', operationId: 'op-u5-regression' });
  assert.equal(regressionOpen.ok, true, JSON.stringify(regressionOpen));
  assert.equal(regressionOpen.value.securityState.rdpLevel, 'rdp1');
  assert.equal(regressionOpen.value.securityState.policy.operation, 'regression');
  assert.equal(regressionOpen.value.securityState.policy.writeAllowed, false);
  assert.equal(regressionOpen.value.securityState.policy.rdp1RegressionAllowed, true);
  await regression.close();
});

test('P1-2 生产服务 open 显式 accessPolicy 闭环：合法非安全策略到达适配器，非法策略预检零适配器拒绝', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-policy-service-'));
  let disposeTools = null;
  t.after(async () => {
    await disposeTools?.();
    rmSync(home, { recursive: true, force: true });
  });
  const u5Probe = standardU5Probe();
  let created = 0;
  let adapterModeEnv = { FAKE_SWD_OPTR: '0x800000aa' };
  const devices = createDeviceService({ now: () => 1000 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: null,
    audit: null,
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    now: () => 1000,
    enumerateProbes: async () => [u5Probe],
    adapterFactory: (options) => {
      created += 1;
      return makeU5Adapter({ ...options, env: adapterModeEnv });
    },
    requestTimeoutMs: 1500,
    closeTimeoutMs: 1000,
  });
  disposeTools = () => debugTools.dispose();
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const rejected = await serviceCall(harness, token, 'debug.session', {
    action: 'open',
    requestId: 'u5-policy-invalid',
    profileRef: TARGET_PROFILE_STM32U5A5,
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: u5Probe.probeRef,
    accessPolicy: { operation: 'debug', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'non-secure' },
  });
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.error.code, 'target/access-denied');
  assert.equal(rejected.error.details.reason, 'trustzone-not-enabled');
  assert.equal(created, 0, '非法策略必须在构造适配器前拒绝');
  const opened = await serviceCall(harness, token, 'debug.session', {
    action: 'open',
    requestId: 'u5-policy-ns',
    profileRef: TARGET_PROFILE_STM32U5A5,
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: u5Probe.probeRef,
    accessPolicy: { operation: 'debug', rdpLevel: 'rdp0', trustZone: true, accessDomain: 'non-secure' },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(created, 1);
  assert.equal(opened.value.target.security.accessDomain, 'non-secure');
  assert.equal(opened.value.target.security.accessPort, 1);
  const closed = await serviceCall(harness, token, 'debug.session', {
    action: 'close', devSessionId: opened.value.session.sessionId, generation: opened.value.session.generation,
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
});

test('P1-3 寄存器命名契约：psr 映射到真实 OpenOCD Cortex-M xPSR，未知 Tcl 命令与未知 SWD 架构拒绝', () => {
  assert.equal(openOcdRegisterName('psr'), 'xPSR');
  assert.equal(openOcdRegisterName('XPSR'), 'xPSR');
  assert.equal(openOcdRegisterName('pc'), 'pc');
  assert.equal(openOcdRegisterName('evil; exec x'), null);
  assert.equal(openOcdRegisterName(null), null);
  assert.throws(() => tclScriptFor('exec calc.exe'), TypeError);
  assert.throws(() => tclScriptFor('reg pc; exec calc.exe'), TypeError);
  assert.throws(() => tclScriptFor('flash write_image erase "a.bin" 0x08000000 bin; exec x'), TypeError);
  assert.match(tclScriptFor('reg xPSR'), /catch \{reg xPSR\}/);
  assert.match(tclScriptFor('dap apsel 1'), /catch \{dap apsel 1\}/);
  assert.match(tclScriptFor('read_memory 0x40022040 32 1'), /catch \{read_memory 0x40022040 32 1\}/);
  assert.throws(() => createOpenOcdAdapter({
    command: process.execPath,
    scriptsDir: process.cwd(),
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetName: 'custom.cpu',
    targetConfig: 'target/custom.cfg',
    targetChip: 'custom-riscv',
    interfaceConfig: 'interface/cmsis-dap.cfg',
  }), (error) => error.code === 'device/unsupported' && error.reason === 'openocd-target-unsupported');
});

test('P1-5/P1-6 U5 身份钉死 24-hex UID 与逻辑目标前缀大小写无关规范化', async () => {
  const uid = U5_UID;
  const otherUid = 'ABCDEF0123456789ABCDEF01';
  assert.equal(STM32U5A5_TARGET_PROFILE.chip.deviceRefPattern.test(`stm32u5a5:${uid}`), true);
  assert.equal(STM32U5A5_TARGET_PROFILE.chip.deviceRefPattern.test(`STM32U5A5:${uid.toLowerCase()}`), true);
  assert.equal(STM32U5A5_TARGET_PROFILE.chip.deviceRefPattern.test(`stm32u5a5:${uid}00`), false);
  assert.equal(STM32U5A5_TARGET_PROFILE.chip.deviceRefPattern.test('stm32u5a5:SERIAL'), false);
  assert.equal(STM32U5A5_TARGET_PROFILE.chip.serialPattern.test(uid), true);
  assert.equal(STM32U5A5_TARGET_PROFILE.chip.serialPattern.test('SERIAL'), false);
  assert.equal(STM32U5A5_TARGET_PROFILE.chip.serialPattern.test('123456'), false);
  assert.equal(STM32U5A5_TARGET_PROFILE.chip.serialPattern.test(`stm32u5a5:${uid}`), false);
  for (const badRef of [
    'stm32u5a5:SERIAL', 'stm32u5a5:123456', `stm32u5a5:${uid.slice(0, 23)}`,
    `stm32u5a5:${uid}00`, 'stm32u5a5:host:123', 'stm32u5a5:00:11', 'STM32U5A5:123456',
  ]) {
    const checked = verifyStm32U5A5Identity({ deviceRef: badRef, probe: { serial: U5_SERIAL } });
    assert.equal(checked.ok, false, badRef);
    assert.equal(checked.error.details.reason, 'target-identity-incomplete', badRef);
  }
  const caseOk = verifyStm32U5A5Identity({
    deviceRef: `STM32U5A5:${uid.toLowerCase()}`,
    probe: { serial: U5_SERIAL },
  });
  assert.equal(caseOk.ok, true, JSON.stringify(caseOk));
  assert.equal(caseOk.deviceId, `stm32u5a5:${uid}`);
  assert.equal(caseOk.probeSerial, U5_SERIAL);
  const badUidField = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${uid}`, uid: 'SERIAL', probe: { serial: U5_SERIAL },
  });
  assert.equal(badUidField.ok, false);
  assert.equal(badUidField.error.details.reason, 'target-identity-incomplete');
  // 探针序列号不能冒充目标 UID（expectedSerial/uid 是目标身份字段）。
  const probeAsExpectedSerial = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${uid}`, expectedSerial: U5_SERIAL, probe: { serial: U5_SERIAL },
  });
  assert.equal(probeAsExpectedSerial.ok, false);
  assert.equal(probeAsExpectedSerial.error.details.reason, 'target-identity-incomplete');
  const uidConflict = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${uid}`, uid: otherUid, probe: { serial: U5_SERIAL },
  });
  assert.equal(uidConflict.ok, false);
  assert.equal(uidConflict.error.code, 'target/identity-mismatch');
  assert.equal(uidConflict.error.details.reason, 'stm32u5a5-uid-mismatch');
  const targetConflict = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${uid}`,
    target: { uid: otherUid },
    probe: { serial: U5_SERIAL },
  });
  assert.equal(targetConflict.ok, false);
  assert.equal(targetConflict.error.details.reason, 'stm32u5a5-uid-mismatch');
  const devIdConflict = verifyStm32U5A5Identity({
    deviceRef: `stm32u5a5:${uid}`,
    dbgmcuDevId: '0x481', observedDevId: '0x482',
    probe: { serial: U5_SERIAL },
  });
  assert.equal(devIdConflict.ok, false);
  assert.equal(devIdConflict.error.details.reason, 'stm32u5a5-device-id-mismatch');

  assert.equal(targetDeviceIdProblem(`STM32U5A5:${uid.toLowerCase()}`), null);
  assert.equal(canonicalTargetDeviceId(`STM32U5A5:${uid.toLowerCase()}`), `stm32u5a5:${uid}`);
  assert.equal(canonicalTargetDeviceId(`ESP32S3:cc:68:c7:8d:b4:0c`), 'esp32s3:CC:68:C7:8D:B4:0C');
  for (const bad of ['stm32u5a5:123456', 'STM32U5A5:123456', 'stm32u5a5:host:123', 'stm32u5a5:00:11']) {
    assert.notEqual(targetDeviceIdProblem(bad), null, bad);
    assert.equal(canonicalTargetDeviceId(bad), null, bad);
  }
  const trustedUpper = persistentTargetIdentity({ targetDeviceId: `STM32U5A5:${uid.toLowerCase()}`, role: 'debug' });
  assert.equal(trustedUpper.identityTrusted, true);
  assert.equal(trustedUpper.identityKind, 'debug-target');
  assert.equal(trustedUpper.objectKey, `serial:target:stm32u5a5:${uid}`);
  const trustedLower = persistentTargetIdentity({ targetDeviceId: `stm32u5a5:${uid.toLowerCase()}`, role: 'serial' });
  assert.equal(trustedLower.objectKey, trustedUpper.objectKey);
  for (const bad of ['stm32u5a5:123456', 'STM32U5A5:123456', 'stm32u5a5:host:123', 'stm32u5a5:00:11']) {
    const ephemeral = persistentTargetIdentity({ targetDeviceId: bad, role: 'serial' });
    assert.equal(ephemeral.identityTrusted, false, bad);
    assert.equal(ephemeral.objectKey.startsWith('temp:serial:'), true, bad);
  }
});

test('P2 补强：bank 对象 selector、legacy compose 兼容校验、targetProfile 校验完整性', () => {
  const bank1 = validateStm32U5A5FlashRange({
    offset: '0x08000000', size: '0x2000', bank: { id: 'bank1' },
  });
  assert.equal(bank1.ok, true, JSON.stringify(bank1));
  assert.equal(bank1.value.bank, 0);
  assert.equal(bank1.value.bankName, 'bank1');
  const bank2 = validateStm32U5A5FlashRange({
    offset: '0x08200000', size: '0x4000', bank: { name: 'bank2', index: 1 },
  });
  assert.equal(bank2.ok, true, JSON.stringify(bank2));
  assert.equal(bank2.value.bank, 1);
  assert.equal(bank2.value.bankName, 'bank2');
  const bankConflict = validateStm32U5A5FlashRange({
    offset: '0x08200000', size: '0x2000', bank: { id: 'bank1', index: 1 },
  });
  assert.equal(bankConflict.ok, false);
  assert.equal(bankConflict.error.details.reason, 'bank-invalid');
  const bank0Bad = validateStm32U5A5FlashRange({
    offset: '0x08000000', size: '0x2000', bank: { id: 'bank0' },
  });
  assert.equal(bank0Bad.ok, false);
  assert.equal(bank0Bad.error.details.reason, 'bank-invalid');
  const bankMismatch = validateStm32U5A5FlashRange({
    offset: '0x08000000', size: '0x2000', bank: { id: 'bank2' },
  });
  assert.equal(bankMismatch.ok, false);
  assert.equal(bankMismatch.error.details.reason, 'bank-mismatch');

  const legacySwd = composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
  });
  assert.equal(legacySwd.profile, 'swd');
  assert.throws(() => composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    probe: ESP32S3_PROBE_PROFILE,
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-target-mismatch');
  assert.throws(() => composeOpenOcdBinding({
    profile: 'esp32-jtag',
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-target-mismatch');
  assert.throws(() => composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    probe: { transport: 'mystery', protocol: 'mystery', serial: 'SN-X' },
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-profile-unknown');
  assert.throws(() => composeOpenOcdBinding({
    profile: 'bad-profile',
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
  }), TypeError);

  const badIndex = {
    ...STM32U5A5_TARGET_PROFILE,
    flash: {
      ...STM32U5A5_TARGET_PROFILE.flash,
      banks: [
        { ...STM32U5A5_TARGET_PROFILE.flash.banks[0], index: 1 },
        STM32U5A5_TARGET_PROFILE.flash.banks[1],
      ],
    },
  };
  assert.throws(() => new TargetProfileRegistry([badIndex]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-flash-config');
  const badId = {
    ...STM32U5A5_TARGET_PROFILE,
    flash: {
      ...STM32U5A5_TARGET_PROFILE.flash,
      banks: [
        { ...STM32U5A5_TARGET_PROFILE.flash.banks[0], id: 'bank2', name: 'bank2' },
        STM32U5A5_TARGET_PROFILE.flash.banks[1],
      ],
    },
  };
  assert.throws(() => new TargetProfileRegistry([badId]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-flash-config');
  const rdpWrong = {
    ...STM32U5A5_TARGET_PROFILE,
    security: {
      ...STM32U5A5_TARGET_PROFILE.security,
      rdp: {
        ...STM32U5A5_TARGET_PROFILE.security.rdp,
        levels: {
          ...STM32U5A5_TARGET_PROFILE.security.rdp.levels,
          'rdp0.5': { level: 0.5, debugAllowed: true, flashWriteAllowed: false },
        },
      },
    },
  };
  assert.throws(() => new TargetProfileRegistry([rdpWrong]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-security-config');
  const rdpMissingHalf = {
    ...STM32U5A5_TARGET_PROFILE,
    security: {
      ...STM32U5A5_TARGET_PROFILE.security,
      rdp: {
        ...STM32U5A5_TARGET_PROFILE.security.rdp,
        levels: {
          rdp0: STM32U5A5_TARGET_PROFILE.security.rdp.levels.rdp0,
          rdp1: STM32U5A5_TARGET_PROFILE.security.rdp.levels.rdp1,
          rdp2: STM32U5A5_TARGET_PROFILE.security.rdp.levels.rdp2,
        },
      },
    },
  };
  assert.throws(() => new TargetProfileRegistry([rdpMissingHalf]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-security-config');
  const genericSerial = {
    ...STM32U5A5_TARGET_PROFILE,
    chip: {
      ...STM32U5A5_TARGET_PROFILE.chip,
      deviceRefPattern: /^stm32u5a5:(.+)$/,
      serialPattern: /^[A-Za-z0-9._:-]{1,128}$/,
    },
  };
  assert.throws(() => new TargetProfileRegistry([genericSerial]), (error) =>
    error.code === 'target/invalid-profile' && error.reason === 'invalid-chip-description');
});

test('P2-4 OpenOCD legacy SWD 路径按新契约：接受 verified SWD-only，拒绝自报 capabilities 与非法能力状态', () => {
  const verifiedSwdOnly = {
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { swd: true, jtag: false },
    capabilityVerification: 'verified',
    capabilitySource: 'dap-info',
    serial: U5_SERIAL,
  };
  const accepted = composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    probe: verifiedSwdOnly,
  });
  assert.equal(accepted.profile, 'swd');
  assert.equal(accepted.transport, 'swd');
  const acceptedMeasured = composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    probe: {
      ...verifiedSwdOnly,
      capabilitySource: 'measured',
    },
  });
  assert.equal(acceptedMeasured.profile, 'swd');
  // 仅自报 legacy capabilities 不得被信任。
  assert.throws(() => composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    probe: {
      transport: 'winusb',
      protocol: 'cmsis-dap-v2',
      capabilities: { swd: true, jtag: true },
      serial: U5_SERIAL,
    },
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-capability-missing');
  // 自报 capabilities + capabilityVerification=verified 仍 fail-closed。
  assert.throws(() => composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    probe: {
      transport: 'winusb',
      protocol: 'cmsis-dap-v2',
      capabilities: { swd: true, jtag: true },
      capabilityVerification: 'verified',
      serial: U5_SERIAL,
    },
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-capability-conflict');
  // 非法/空白 verification 不得当作缺省放行。
  for (const verification of [123, '', '   ', 'bogus']) {
    assert.throws(() => composeOpenOcdBinding({
      profile: DEBUG_OPENOCD_PROFILE_SWD,
      probe: {
        ...verifiedSwdOnly,
        capabilityVerification: verification,
      },
    }), (error) => error.code === 'device/unsupported' && error.reason === 'invalid-capability-verification');
  }
  // 未验证/无 swd 的 verified 描述符仍按缺能力拒绝。
  assert.throws(() => composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    probe: {
      ...verifiedSwdOnly,
      verifiedCapabilities: { swd: false, jtag: true },
    },
  }), (error) => error.code === 'device/unsupported' && error.reason === 'probe-capability-missing');
  // ESP32 legacy JTAG 路径保持既有行为。
  const espLegacy = composeOpenOcdBinding({
    profile: DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
    probe: ESP32S3_PROBE_PROFILE,
  });
  assert.equal(espLegacy.profile, DEBUG_OPENOCD_PROFILE_ESP32_JTAG);
});

test('P1-4 U5 launch/attach 端到端：生产 swdRouted + 默认 SWD 后端 + 无 firmware identity reader；devSessionId 按 U5 逻辑目标比较', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-launch-e2e-'));
  let debugTools = null;
  t.after(async () => {
    await debugTools?.dispose?.();
    rmSync(home, { recursive: true, force: true });
  });
  const elfBuffer = makeMinimalElf(40);
  const elfPath = join(home, 'u5.elf');
  writeFileSync(elfPath, elfBuffer);
  const elfSha = sha256Of(elfBuffer);
  const firmware = Buffer.from('U5-LAUNCH-FIRMWARE-FIXTURE');
  const firmwareSha = sha256Of(firmware);
  const firmwarePath = 'C:\\private\\u5\\u5.bin';
  const configPath = 'C:/private/u5/skylight-flash-config.json';
  const manifestPath = 'C:/private/u5/flash-manifest.json';
  const fileSystem = createVirtualFileSystem({
    [firmwarePath]: firmware,
    [configPath]: Buffer.from(JSON.stringify({
      chip: 'stm32u5a5',
      flashMode: 'dio',
      flashSize: '4MB',
      flashFreq: '80m',
      flashFiles: [{ offset: '0x08200000', file: 'u5.bin' }],
    })),
    [manifestPath]: Buffer.from(JSON.stringify({
      chip: 'stm32u5a5',
      flashMode: 'dio',
      flashSize: '4MB',
      flashFreq: '80m',
      sourceElfSha256: elfSha,
      sourceElfSize: elfBuffer.length,
      imageSha256: firmwareSha,
      imageSize: firmware.length,
    })),
  });
  const flashAdapterCalls = [];
  const flashCapability = createProductionDebugFlashCapability({
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    flashRecords: createFlashRecordStore(),
    now: () => 1000,
    fileSystem,
    adapterFactory: (options) => {
      flashAdapterCalls.push({
        profile: options.profile ?? null,
        targetName: options.targetName ?? null,
        targetConfig: options.targetConfig ?? null,
        targetChip: options.targetChip ?? null,
        expectedSerial: options.expectedSerial ?? null,
        accessPolicy: options.accessPolicy ?? null,
      });
      const adapter = createOpenOcdAdapter({
        ...options,
        command: process.execPath,
        prefixArgs: [SWD_FIXTURE],
        scriptsDir: process.cwd(),
        env: { ...process.env, ...u5FakeOpenOcdEnv() },
        startupTimeoutMs: 5000,
        requestTimeoutMs: 2000,
        connectTimeoutMs: 1000,
        connectionLogSettleMs: 50,
        closeGraceMs: 300,
        killWaitMs: 2000,
      });
      adapters.add(adapter);
      return adapter;
    },
  });
  assert.ok(flashCapability, 'createProductionDebugFlashCapability must be constructed');
  const serialFake = {
    getSession(id, { scope: sessionScope } = {}) {
      assert.equal(sessionScope?.projectKey, 'project-u5');
      if (id === 'u5-serial-session') return { getInfo: () => ({ targetDeviceId: `stm32u5a5:${U5_UID}`, deviceId: U5_SERIAL }) };
      if (id === 'u5-serial-other') return { getInfo: () => ({ targetDeviceId: `stm32u5a5:${'B'.repeat(24)}` }) };
      if (id === 'u5-serial-short') return { getInfo: () => ({ targetDeviceId: 'stm32u5a5:123456' }) };
      return null;
    },
  };
  const u5Probe = standardU5Probe();
  const devices = createDeviceService({ now: () => 1000 });
  const debugAdapters = [];
  const debugAdapterPolicies = [];
  // 不提供 readFirmwareIdentity：U5 launch 不得依赖未注入的读取器。
  debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: serialFake,
    audit: null,
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    now: () => 1000,
    elfs: { u5arm: elfPath },
    enumerateProbes: async () => [u5Probe],
    flashCapability,
    adapterFactory: (options) => {
      const { probe: probeBinding, rawProbe: topRawProbe, ...adapterOptions } = options;
      debugAdapterPolicies.push(options.accessPolicy ?? null);
      const adapter = createOpenOcdAdapter({
        ...adapterOptions,
        probe: topRawProbe ?? probeBinding?.rawProbe ?? probeBinding,
        command: process.execPath,
        prefixArgs: [SWD_FIXTURE],
        scriptsDir: process.cwd(),
        env: { ...process.env, ...u5FakeOpenOcdEnv() },
        expectedSerial: U5_SERIAL,
        adapterSerial: U5_SERIAL,
        startupTimeoutMs: 5000,
        requestTimeoutMs: 1500,
        connectTimeoutMs: 1000,
        connectionLogSettleMs: 50,
        closeGraceMs: 300,
        killWaitMs: 2000,
      });
      adapters.add(adapter);
      debugAdapters.push(adapter);
      return adapter;
    },
    requestTimeoutMs: 1500,
    closeTimeoutMs: 1000,
  });
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const base = {
    profileRef: TARGET_PROFILE_STM32U5A5,
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: u5Probe.probeRef,
    elfRef: 'u5arm',
  };
  const baseFlash = {
    firmwarePath,
    offset: '0x08200000',
    format: 'bin',
    sha256: firmwareSha,
    verify: true,
    timeoutMs: 3000,
  };
  // probeSerial 只绑定探针真实序列号；把 U5 目标 UID 当 probeSerial 必须拒绝。
  const probeAsTarget = await serviceCall(harness, token, 'debug.session', {
    action: 'launch',
    requestId: 'u5-launch-probe-as-target',
    ...base,
    flash: { ...baseFlash, probeSerial: U5_UID },
  });
  assert.equal(probeAsTarget.ok, false, JSON.stringify(probeAsTarget));
  assert.equal(probeAsTarget.error.code, 'permission_denied');
  assert.equal(probeAsTarget.error.details.reason, 'flash-target-mismatch');
  // 探针序列号边界：expectedSerial/probeSerial 传探针序列号可以通过目标比较（但仍须与真实探针一致）。
  // devSessionId 指向另一块 U5 板或非法短 UID 形态时必须拒绝。
  const otherSession = await serviceCall(harness, token, 'debug.session', {
    action: 'launch',
    requestId: 'u5-launch-session-other',
    ...base,
    flash: { ...baseFlash, devSessionId: 'u5-serial-other' },
  });
  assert.equal(otherSession.ok, false, JSON.stringify(otherSession));
  assert.equal(otherSession.error.details.reason, 'flash-session-target-mismatch');
  const shortSession = await serviceCall(harness, token, 'debug.session', {
    action: 'launch',
    requestId: 'u5-launch-session-short',
    ...base,
    flash: { ...baseFlash, devSessionId: 'u5-serial-short' },
  });
  assert.equal(shortSession.ok, false, JSON.stringify(shortSession));
  assert.equal(shortSession.error.details.reason, 'flash-session-target-mismatch');
  const missingSession = await serviceCall(harness, token, 'debug.session', {
    action: 'launch',
    requestId: 'u5-launch-session-missing',
    ...base,
    flash: { ...baseFlash, devSessionId: 'u5-serial-missing' },
  });
  assert.equal(missingSession.ok, false, JSON.stringify(missingSession));
  assert.equal(missingSession.error.details.reason, 'flash-session-not-found');
  assert.equal(flashAdapterCalls.length, 0, '前置拒绝不得构造 flash 适配器');
  // U5 不得误路由到 esptool/JTAG 后端。
  for (const [backend, transport] of [['openocd-jtag', 'jtag'], ['esptool', 'serial'], ['openocd', 'jtag']]) {
    const wrongRoute = await serviceCall(harness, token, 'debug.session', {
      action: 'launch',
      requestId: `u5-launch-route-${backend}-${transport}`,
      ...base,
      flash: { ...baseFlash, backend, transport },
    });
    assert.equal(wrongRoute.ok, false, JSON.stringify(wrongRoute));
    assert.equal(wrongRoute.error.code, 'invalid_argument', JSON.stringify(wrongRoute));
    assert.equal(wrongRoute.error.details.reason, 'flash-target-route-invalid', JSON.stringify(wrongRoute));
  }
  assert.equal(flashAdapterCalls.length, 0, '错误路由必须在构造 flash 适配器前拒绝');

  const launched = await serviceCall(harness, token, 'debug.session', {
    action: 'launch',
    requestId: 'u5-launch-ok',
    ...base,
    flash: { ...baseFlash, devSessionId: 'u5-serial-session' },
  });
  assert.equal(launched.ok, true, JSON.stringify(launched));
  assert.equal(launched.value.mode, 'launch');
  assert.equal(launched.value.target.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(launched.value.target.uid, U5_UID);
  assert.equal(launched.value.launch.flash.performed, true);
  assert.equal(launched.value.launch.flash.outcome, 'succeeded');
  assert.equal(launched.value.launch.flash.verification, 'passed');
  assert.equal(launched.value.launch.flash.backend, 'openocd');
  assert.equal(launched.value.launch.flash.transport, 'swd');
  assert.equal(flashAdapterCalls.length, 1);
  assert.equal(flashAdapterCalls[0].profile, DEBUG_OPENOCD_PROFILE_SWD);
  assert.equal(flashAdapterCalls[0].targetName, DEBUG_OPENOCD_STM32U5_TARGET_NAME);
  assert.equal(flashAdapterCalls[0].targetConfig, DEBUG_OPENOCD_STM32U5_TARGET_CONFIG);
  assert.equal(flashAdapterCalls[0].targetChip, TARGET_PROFILE_STM32U5A5);
  assert.equal(flashAdapterCalls[0].expectedSerial, U5_SERIAL);
  assert.equal(debugAdapters.length, 1, 'flash 完成且校验通过后才打开调试适配器');
  const launchClosed = await serviceCall(harness, token, 'debug.session', {
    action: 'close', devSessionId: launched.value.session.sessionId, generation: launched.value.session.generation,
  });
  assert.equal(launchClosed.ok, true, JSON.stringify(launchClosed));

  const attached = await serviceCall(harness, token, 'debug.session', {
    action: 'attach',
    requestId: 'u5-attach-ok',
    ...base,
  });
  assert.equal(attached.ok, true, JSON.stringify(attached));
  assert.equal(attached.value.mode, 'attach');
  assert.equal(attached.value.attach.neverFlashes, true);
  assert.equal(attached.value.launch?.flash?.performed ?? false, false);
  assert.equal(attached.value.target.deviceId, `stm32u5a5:${U5_UID}`);
  assert.equal(flashAdapterCalls.length, 1, 'attach 绝不调用 flash 能力');
  assert.equal(debugAdapters.length, 2);
  const attachClosed = await serviceCall(harness, token, 'debug.session', {
    action: 'close', devSessionId: attached.value.session.sessionId, generation: attached.value.session.generation,
  });
  assert.equal(attachClosed.ok, true, JSON.stringify(attachClosed));

  // 策略别名透传：顶层 accessPolicy/securityPolicy 与 flash 级策略一致时到达 Flash 后端
  // 适配器并生效；两层矛盾或顶层两别名矛盾时在构造任何适配器前 fail-closed。
  const policy = { operation: 'flash', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure' };
  const conflicting = { ...policy, accessDomain: 'non-secure' };
  const flashCallsBeforePolicy = flashAdapterCalls.length;
  const debugAdaptersBeforePolicy = debugAdapters.length;
  const topConflict = await serviceCall(harness, token, 'debug.session', {
    action: 'launch',
    requestId: 'u5-launch-policy-top-conflict',
    ...base,
    accessPolicy: policy,
    securityPolicy: conflicting,
    flash: { ...baseFlash, devSessionId: 'u5-serial-session' },
  });
  assert.equal(topConflict.ok, false, JSON.stringify(topConflict));
  assert.equal(topConflict.error.code, 'invalid_argument');
  assert.equal(topConflict.error.details.reason, 'access-policy-conflict');
  const flashLevelConflict = await serviceCall(harness, token, 'debug.session', {
    action: 'launch',
    requestId: 'u5-launch-policy-flash-conflict',
    ...base,
    accessPolicy: policy,
    flash: { ...baseFlash, devSessionId: 'u5-serial-session', securityPolicy: conflicting },
  });
  assert.equal(flashLevelConflict.ok, false, JSON.stringify(flashLevelConflict));
  assert.equal(flashLevelConflict.error.code, 'invalid_argument');
  assert.equal(flashLevelConflict.error.details.reason, 'access-policy-conflict');
  assert.equal(flashAdapterCalls.length, flashCallsBeforePolicy, '策略矛盾不得构造 Flash 适配器');
  assert.equal(debugAdapters.length, debugAdaptersBeforePolicy, '策略矛盾不得构造调试适配器');
  // 同一策略分别通过 accessPolicy 与 securityPolicy 提供不矛盾，允许继续。
  const policyLaunch = await serviceCall(harness, token, 'debug.session', {
    action: 'launch',
    requestId: 'u5-launch-policy-ok',
    ...base,
    accessPolicy: policy,
    flash: { ...baseFlash, securityPolicy: policy, devSessionId: 'u5-serial-session' },
  });
  assert.equal(policyLaunch.ok, true, JSON.stringify(policyLaunch));
  assert.equal(flashAdapterCalls.length, flashCallsBeforePolicy + 1);
  assert.deepEqual(flashAdapterCalls.at(-1).accessPolicy, policy, 'Flash 后端必须把 accessPolicy 透传给适配器');
  assert.deepEqual(debugAdapterPolicies.at(-1), policy, '调试适配器同样收到显式安全策略');
  const policyClosed = await serviceCall(harness, token, 'debug.session', {
    action: 'close', devSessionId: policyLaunch.value.session.sessionId, generation: policyLaunch.value.session.generation,
  });
  assert.equal(policyClosed.ok, true, JSON.stringify(policyClosed));
});

test('P1-4 Flash 后端不信任适配器自报 securityState：篡改原始证据/摘要/identity 关系均拒绝写入', async (t) => {
  const firmware = Buffer.from('U5-FLASH-TAMPER-FIXTURE');
  const firmwareSha = sha256Of(firmware);
  const firmwarePath = 'C:\\private\\u5\\tamper.bin';
  const fileSystem = createVirtualFileSystem({ [firmwarePath]: firmware });
  const allow = async (request, options) => {
    options.finalSubmit({ ok: true });
    return { ok: true };
  };
  const makeBackend = (tamper) => {
    const adapters = [];
    const backend = createOpenOcdFlashBackend({
      profile: DEBUG_OPENOCD_PROFILE_SWD,
      expectedSerial: U5_SERIAL,
      targetName: DEBUG_OPENOCD_STM32U5_TARGET_NAME,
      targetConfig: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
      targetChip: TARGET_PROFILE_STM32U5A5,
      chipIdentity: DEBUG_OPENOCD_STM32U5_CHIP_IDENTITY,
      fileSystem,
      now: () => 1000,
      adapterFactory: (options) => {
        const real = createOpenOcdAdapter({
          ...options,
          command: process.execPath,
          prefixArgs: [SWD_FIXTURE],
          scriptsDir: process.cwd(),
          env: { ...process.env, ...u5FakeOpenOcdEnv({ FAKE_SWD_OPTR: '0x000000bb' }) },
          startupTimeoutMs: 5000,
          requestTimeoutMs: 2000,
          connectTimeoutMs: 1000,
          connectionLogSettleMs: 50,
          closeGraceMs: 300,
          killWaitMs: 2000,
        });
        adapters.push(real);
        return {
          capabilities: real.capabilities,
          stats: () => (typeof real.stats === 'function' ? real.stats() : {}),
          request: async (request) => {
            const reply = await real.request(request);
            if (request?.method === 'open' && reply?.ok === true && typeof tamper === 'function') {
              return tamper(reply);
            }
            return reply;
          },
          close: () => real.close(),
        };
      },
    });
    return { backend, adapters };
  };
  const resignRawEvidence = (reply, changes) => {
    const rawEvidence = { ...reply.value.securityState.rawEvidence, ...changes };
    return {
      ...reply,
      value: {
        ...reply.value,
        securityState: {
          ...reply.value.securityState,
          rawEvidence,
          evidenceDigest: stm32U5SecurityEvidenceDigest(rawEvidence),
        },
      },
    };
  };
  const tamperCases = [
    ['derived-field-mismatch', (reply) => ({
      ...reply,
      value: {
        ...reply.value,
        securityState: { ...reply.value.securityState, optr: '0x000000aa', rdpByte: '0xaa', rdpLevel: 'rdp0' },
      },
    })],
    ['digest-mismatch', (reply) => ({
      ...reply,
      value: {
        ...reply.value,
        securityState: { ...reply.value.securityState, evidenceDigest: '0'.repeat(64) },
      },
    })],
    ['uid-evidence-mismatch', (reply) => resignRawEvidence(reply, {
      uid: 'ABCDEF0123456789ABCDEF01',
    })],
    ['dev-id-evidence-mismatch', (reply) => resignRawEvidence(reply, {
      devIdRaw: '0x00000481',
    })],
    ['probe-serial-evidence-mismatch', (reply) => resignRawEvidence(reply, {
      probeSerial: 'SN-U5-OTHER-9999',
    })],
    ['domain-without-trustzone', (reply) => ({
      ...reply,
      value: {
        ...reply.value,
        securityState: {
          ...reply.value.securityState,
          accessDomain: 'non-secure',
          accessPort: 1,
          apSelectionCommand: null,
        },
      },
    })],
  ];
  for (const [detail, tamper] of tamperCases) {
    const { backend, adapters } = makeBackend(tamper);
    const result = await backend.execute({
      action: 'flash',
      firmwarePath,
      offset: '0x08200000',
      expectedChip: 'stm32u5a5',
      verify: true,
      sha256: firmwareSha,
      probeSerial: U5_SERIAL,
      expectedSerial: U5_SERIAL,
    }, { beforeHardware: allow });
    assert.equal(result.ok, false, `${detail}: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, 'device/unverified', `${detail}: ${JSON.stringify(result)}`);
    assert.equal(result.error.details.reason, 'security-state-evidence-invalid', detail);
    assert.equal(result.error.details.detail, detail);
    assert.equal(result.executed, false, detail);
    assert.equal(adapters.length, 1, detail);
    await adapters[0].close();
  }
});

test('P0-1 WinUSB 脚本：Bulk=2/IN 端点选择、WinUsb_Initialize 失败释放句柄与取消/超时结构化传递', async () => {
  assert.equal(WINUSB_PIPE_TYPE_CONTROL, 0);
  assert.equal(WINUSB_PIPE_TYPE_ISOCHRONOUS, 1);
  assert.equal(WINUSB_PIPE_TYPE_BULK, 2);
  assert.equal(WINUSB_PIPE_TYPE_INTERRUPT, 3);
  assert.equal(USB_ENDPOINT_DIRECTION_IN, 0x80);
  const script = WINDOWS_CMSIS_ENUMERATION_SCRIPT;
  // USBD_PIPE_TYPE: Control=0, Isochronous=1, Bulk=2, Interrupt=3；绝不能再把 Control 当 Bulk。
  assert.equal(/PipeType\s*==\s*0/.test(script), false, 'WinUSB 脚本不得把 Control(0) 当批量端点');
  assert.match(script, /const uint UsbdPipeTypeBulk = 2;/);
  assert.match(script, /const byte UsbEndpointDirectionIn = 0x80;/);
  assert.match(script, /pipe\.PipeType == UsbdPipeTypeBulk/);
  assert.match(script, /pipe\.PipeId != 0/);
  assert.match(script, /\(pipe\.PipeId & UsbEndpointDirectionIn\) != 0/);
  assert.match(script, /if \(!sawBulkIn\) maxPacket = 0;/);
  assert.match(script, /if \(WinUsb_QueryPipe\(winUsbHandle, 0, i, ref pipe\)\)/);
  assert.match(script, /finally \{ WinUsb_Free\(winUsbHandle\); CloseHandle\(fileHandle\); \}/);
  // WinUsb_Initialize 失败分支必须释放 CreateFile 得到的 fileHandle，避免句柄泄漏。
  assert.equal(script.includes('if (!WinUsb_Initialize(fileHandle, out winUsbHandle)) {\n        CloseHandle(fileHandle);'), true,
    'WinUsb_Initialize 失败时须 CloseHandle(fileHandle)');
  assert.equal(script.includes('catch { CloseHandle(fileHandle); return "{\\"error\\":\\"winusb-init-failed\\"}"; }'), true,
    'WinUsb_Initialize 抛异常时也须 CloseHandle(fileHandle)');

  const select = selectWinUsbBulkInMaxPacketSize;
  assert.equal(select([]), 0);
  assert.equal(select([{ PipeType: 0, PipeId: 0x81, MaximumPacketSize: 512 }]), 0, 'Control 不得被选中');
  assert.equal(select([{ PipeType: 1, PipeId: 0x81, MaximumPacketSize: 512 }]), 0, 'Isochronous 不得被选中');
  assert.equal(select([{ PipeType: 3, PipeId: 0x81, MaximumPacketSize: 512 }]), 0, 'Interrupt 不得被选中');
  assert.equal(select([{ PipeType: 2, PipeId: 0x01, MaximumPacketSize: 512 }]), 0, 'Bulk OUT 不得被选中');
  assert.equal(select([{ PipeType: 2, PipeId: 0x00, MaximumPacketSize: 512 }]), 0, '端点 0 不得被选中');
  assert.equal(select([{ PipeType: 2, PipeId: 0x81, MaximumPacketSize: 0 }]), 0, '非法包长被忽略');
  assert.equal(select([
    { PipeType: 0, PipeId: 0x81, MaximumPacketSize: 512 },
    { PipeType: 2, PipeId: 0x82, MaximumPacketSize: 64 },
    { PipeType: 2, PipeId: 0x81, MaximumPacketSize: 512 },
  ]), 512);
  assert.equal(select([{ pipeType: 2, pipeId: 0x83, maximumPacketSize: 512 }]), 512);
  assert.equal(select('not-array'), 0);

  // 读取器边界：只能替换 OS runner，不访问真实 PowerShell/WinUSB。
  let seenSignal = null;
  let seenTimeout = null;
  let runnerCalls = 0;
  const signal = new AbortController().signal;
  const devices = await readWindowsCmsisDapV2Devices({
    timeoutMs: 1234,
    signal,
    run: async (command, args, options) => {
      runnerCalls += 1;
      seenSignal = options.signal ?? null;
      seenTimeout = options.timeout;
      assert.match(String(command), /powershell/i);
      assert.equal(args.includes('-EncodedCommand'), true);
      return { stdout: JSON.stringify([{ ...CMSIS_RAW_DEVICE, serial: U5_SERIAL }]), stderr: '' };
    },
  });
  assert.equal(runnerCalls, 1);
  assert.equal(seenSignal, signal);
  assert.equal(seenTimeout, 1234);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].path, CMSIS_WINUSB_PATH);
  assert.equal(devices[0].serial, U5_SERIAL);
  assert.equal(devices[0].maxPacketSize, 512);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => readWindowsCmsisDapV2Devices({
    signal: preAborted.signal,
    run: async () => assert.fail('已取消时不得调用 runner'),
  }), (error) => error.code === 'probe/enumeration-failed'
    && error.reason === 'winusb-enumeration-aborted'
    && error.details.reason === 'winusb-enumeration-aborted');

  await assert.rejects(() => readWindowsCmsisDapV2Devices({
    timeoutMs: 2345,
    run: async () => {
      throw Object.assign(new Error('runner timeout'), { killed: true, signal: 'SIGTERM' });
    },
  }), (error) => error.code === 'probe/enumeration-failed'
    && error.reason === 'winusb-enumeration-timeout'
    && error.details.timeoutMs === 2345);

  const aborting = new AbortController();
  await assert.rejects(() => readWindowsCmsisDapV2Devices({
    signal: aborting.signal,
    run: async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
    },
  }), (error) => error.code === 'probe/enumeration-failed'
    && error.reason === 'winusb-enumeration-aborted'
    && error.details.aborted === true);
});

test('ADV-002 默认枚举并发隔离：慢 CMSIS 独立超时，外部 AbortSignal/cancelRequested 传播且不阻塞 ESP32', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'u5-adv002-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ESP_PORT = {
    path: '/dev/ttyUSB-U5-ADV002',
    vendorId: '303A',
    productId: '1001',
    serialNumber: 'CC:68:C7:8D:B4:0C',
  };
  const makeCtx = (extra = {}) => ({
    scope: { level: 'project', projectKey: 'project-u5' },
    identity: { actor: 'adv-002', kind: 'mcp' },
    client: { kind: 'mcp', pid: 1 },
    controlAuthorizer: createControlAuthorizer({ now: () => 1000 }),
    ...extra,
  });
  const runScenario = async ({ timeoutMs = 5000, abortAfterMs = null, cancelAfterMs = null }) => {
    const events = [];
    let seenSignal = null;
    let espStartedAtAbort = null;
    const provider = createCmsisDapV2Provider({
      readDevices: (context) => {
        events.push('cmsis-start');
        seenSignal = context?.signal ?? null;
        return new Promise((resolve) => {
          const signal = context?.signal ?? null;
          const finish = () => {
            espStartedAtAbort = events.includes('esp-start');
            events.push('cmsis-abort');
            resolve([]);
          };
          if (signal === null) return; // 未收到 signal 则模拟一直挂起（由服务超时兜底）
          if (signal.aborted === true) finish();
          else signal.addEventListener('abort', finish, { once: true });
        });
      },
    });
    const devices = createDeviceService({ now: () => 1000 });
    const debugTools = createDebugToolService({
      enabled: true,
      devices,
      serial: null,
      audit: null,
      env: {
        ...process.env,
        SKYLIGHT_DEBUG_OPENOCD: '1',
        SKYLIGHT_HOME: home,
        SKYLIGHT_OPENOCD_PATH: process.execPath,
      },
      platform: 'linux',
      now: () => 1000,
      cmsisDapV2Provider: provider,
      cmsisEnumerationTimeoutMs: timeoutMs,
      listSerialPorts: async () => {
        events.push('esp-start');
        return [ESP_PORT];
      },
      requestTimeoutMs: 1500,
      closeTimeoutMs: 1000,
    });
    const controller = new AbortController();
    let cancelFlag = false;
    const pending = debugTools.command({
      ctx: makeCtx({
        signal: controller.signal,
        cancelRequested: () => cancelFlag,
      }),
      action: 'debug.session',
      params: { projectKey: 'project-u5', action: 'probes' },
    });
    if (abortAfterMs !== null) setTimeout(() => controller.abort(), abortAfterMs);
    if (cancelAfterMs !== null) setTimeout(() => { cancelFlag = true; }, cancelAfterMs);
    const result = await pending;
    await debugTools.dispose();
    return { result, events, seenSignal, espStartedAtAbort };
  };

  // 1) CMSIS 慢 provider 在独立预算处被中止；ESP32 并发枚举结果不被阻塞。
  {
    const { result, events, seenSignal, espStartedAtAbort } = await runScenario({ timeoutMs: 40 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(events.includes('cmsis-start'), true);
    assert.equal(events.includes('esp-start'), true);
    assert.equal(espStartedAtAbort, true, 'ESP32 枚举必须在 CMSIS 超时中止前已并发启动');
    assert.equal(seenSignal?.aborted, true, '超时必须中止传给 provider 的独立 signal');
    const espProbe = result.value.probes.find((probe) => probe.id === 'esp32s3-usb-jtag');
    assert.ok(espProbe, `慢 CMSIS 不得阻塞 ESP32 探针返回: ${JSON.stringify(result.value.probes)}`);
    const timeoutError = result.value.enumeration.errors.find((entry) => entry.reason === 'winusb-enumeration-timeout');
    assert.ok(timeoutError, JSON.stringify(result.value.enumeration.errors));
    assert.equal(timeoutError.code, 'probe/enumeration-failed');
    assert.equal(timeoutError.timeoutMs, 40);
  }
  // 2) 外部 AbortSignal 取消传播到 provider，并结构化返回 aborted。
  {
    const { result, events, seenSignal } = await runScenario({ timeoutMs: 5000, abortAfterMs: 20 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(events.includes('cmsis-abort'), true);
    assert.equal(seenSignal?.aborted, true, '外部取消必须传播到 provider signal');
    const aborted = result.value.enumeration.errors.find((entry) => entry.reason === 'winusb-enumeration-aborted');
    assert.ok(aborted, JSON.stringify(result.value.enumeration.errors));
    assert.equal(aborted.code, 'probe/enumeration-failed');
    assert.equal(result.value.probes.some((probe) => probe.id === 'esp32s3-usb-jtag'), true,
      '取消 CMSIS 不得丢弃已完成的 ESP32 枚举');
  }
  // 3) cancelRequested() 轮询取消同样传播到 provider，不等待总预算耗尽。
  {
    const { result, events, seenSignal, espStartedAtAbort } = await runScenario({ timeoutMs: 5000, cancelAfterMs: 20 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(events.includes('cmsis-abort'), true);
    assert.equal(seenSignal?.aborted, true, 'cancelRequested 必须传播到 provider signal');
    assert.equal(espStartedAtAbort, true, 'ESP32 应在取消前并发启动');
    assert.ok(result.value.enumeration.errors.find((entry) => entry.reason === 'winusb-enumeration-aborted'),
      JSON.stringify(result.value.enumeration.errors));
  }
});

test('策略与路由收口：accessPolicy/securityPolicy 冲突 fail-closed、直接 Flash 缺 expectedChip 拒绝、ARM 规则统一', async (t) => {
  const policy = { operation: 'flash', rdpLevel: 'rdp0', trustZone: false, accessDomain: 'secure' };
  const sameAlias = resolveStm32U5AccessPolicyAliases({ accessPolicy: policy, securityPolicy: { ...policy } });
  assert.equal(sameAlias.ok, true, JSON.stringify(sameAlias));
  assert.deepEqual(sameAlias.policy, policy);
  const conflictAlias = resolveStm32U5AccessPolicyAliases({
    accessPolicy: policy,
    securityPolicy: { ...policy, accessDomain: 'non-secure' },
  });
  assert.equal(conflictAlias.ok, false, JSON.stringify(conflictAlias));
  assert.equal(conflictAlias.error.code, 'invalid_argument');
  assert.equal(conflictAlias.error.reason, 'access-policy-conflict');
  const invalidAlias = resolveStm32U5AccessPolicyAliases({ accessPolicy: 'not-an-object' });
  assert.equal(invalidAlias.ok, false);
  assert.equal(invalidAlias.error.code, 'invalid_argument');
  assert.equal(invalidAlias.error.reason, 'access-policy-invalid');
  const neitherAlias = resolveStm32U5AccessPolicyAliases({});
  assert.equal(neitherAlias.ok, true);
  assert.equal(neitherAlias.policy, null);
  assert.equal(neitherAlias.provided, false);

  const normalized = normalizeFlashBackendRequest({
    action: 'plan',
    backend: 'openocd',
    transport: 'swd',
    firmwarePath: 'u5.bin',
    offset: '0x08000000',
    format: 'bin',
    expectedChip: 'stm32u5a5',
    accessPolicy: policy,
    securityPolicy: { ...policy },
  });
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  assert.deepEqual(normalized.value.accessPolicy, policy);
  assert.deepEqual(normalized.value.securityPolicy, policy);
  const normalizedConflict = normalizeFlashBackendRequest({
    action: 'plan',
    backend: 'openocd',
    transport: 'swd',
    firmwarePath: 'u5.bin',
    offset: '0x08000000',
    format: 'bin',
    expectedChip: 'stm32u5a5',
    accessPolicy: policy,
    securityPolicy: { ...policy, trustZone: true, accessDomain: 'non-secure' },
  });
  assert.equal(normalizedConflict.ok, false);
  assert.match(normalizedConflict.message, /矛盾/);

  assert.throws(() => createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [SWD_FIXTURE],
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: standardU5Probe(),
    accessPolicy: policy,
    securityPolicy: { ...policy, accessDomain: 'non-secure' },
  }), (error) => error.code === 'invalid_argument' && error.reason === 'access-policy-conflict');

  const home = mkdtempSync(join(tmpdir(), 'u5-direct-flash-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let adapterCreated = 0;
  const flashCapability = createProductionDebugFlashCapability({
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    flashRecords: createFlashRecordStore(),
    now: () => 1000,
    adapterFactory: () => {
      adapterCreated += 1;
      throw new Error('缺少 expectedChip 不得构造 Flash 适配器');
    },
  });
  const direct = await flashCapability.execute({
    action: 'plan',
    backend: 'openocd',
    transport: 'swd',
    firmwarePath: 'u5.bin',
    offset: '0x08000000',
    format: 'bin',
  }, {
    scope: { level: 'project', projectKey: 'project-u5' },
    [FLASH_LIVE_AUTH]: async (_request, options = null) => ({ ok: true, value: options?.finalSubmit?.() }),
  });
  assert.equal(direct.ok, false, JSON.stringify(direct));
  assert.equal(direct.error.code, 'flash/invalid-plan');
  assert.equal(direct.error.details.reason, 'expected-chip-required');
  assert.equal(adapterCreated, 0);

  // TZEN=1 的 U5 显式 accessPolicy 经生产 Flash capability 到达适配器并完成 SWD 烧录。
  const tzAdapterPolicies = [];
  const tzCapability = createProductionDebugFlashCapability({
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    flashRecords: createFlashRecordStore(),
    now: () => 1000,
    fileSystem: createVirtualFileSystem({ 'u5-tz.bin': Buffer.from('U5-TZ-FLASH-FIXTURE') }),
    adapterFactory: (options) => {
      tzAdapterPolicies.push(options.accessPolicy ?? null);
      const adapter = createOpenOcdAdapter({
        ...options,
        command: process.execPath,
        prefixArgs: [SWD_FIXTURE],
        scriptsDir: process.cwd(),
        env: { ...process.env, ...u5FakeOpenOcdEnv({ FAKE_SWD_OPTR: '0x800000aa' }) },
        startupTimeoutMs: 5000,
        requestTimeoutMs: 2000,
        connectTimeoutMs: 1000,
        connectionLogSettleMs: 50,
        closeGraceMs: 300,
        killWaitMs: 2000,
      });
      adapters.add(adapter);
      return adapter;
    },
  });
  const tzPolicy = { operation: 'flash', rdpLevel: 'rdp0', trustZone: true, accessDomain: 'non-secure' };
  const tzFlashed = await tzCapability.execute({
    action: 'flash',
    backend: 'openocd',
    transport: 'swd',
    firmwarePath: 'u5-tz.bin',
    offset: '0x08200000',
    format: 'bin',
    expectedChip: 'stm32u5a5',
    probeSerial: U5_SERIAL,
    verify: true,
    accessPolicy: tzPolicy,
  }, {
    scope: { level: 'project', projectKey: 'project-u5' },
    [FLASH_LIVE_AUTH]: async (_request, options = null) => ({ ok: true, value: options?.finalSubmit?.() }),
  });
  assert.equal(tzFlashed.ok, true, JSON.stringify(tzFlashed));
  assert.equal(tzFlashed.outcome, 'succeeded', JSON.stringify(tzFlashed));
  assert.equal(tzAdapterPolicies.length, 1);
  assert.deepEqual(tzAdapterPolicies[0], tzPolicy, 'TZ Flash 必须把显式 accessPolicy 透传到适配器 open');

  // ARM 目标身份规则统一：含额外冒号的 host:123 形态在 devsession/profile/claim 全链路拒绝。
  assert.notEqual(targetDeviceIdProblem('arm-cortex-m:host:123'), null);
  assert.equal(canonicalTargetDeviceId('arm-cortex-m:host:123'), null);
  assert.equal(parseTargetDeviceRef('arm-cortex-m:host:123', ARM_CORTEX_M_TARGET_PROFILE), null);
  const parsedArm = parseTargetDeviceRef('arm-cortex-m:board-1_a.b', ARM_CORTEX_M_TARGET_PROFILE);
  assert.equal(parsedArm.deviceId, 'arm-cortex-m:BOARD-1_A.B');
  assert.equal(parsedArm.serial, 'BOARD-1_A.B');
  assert.equal(canonicalTargetDeviceId('arm-cortex-m:board-1_a.b'), 'arm-cortex-m:BOARD-1_A.B');
  const claims = createDeviceClaimStore({ now: () => 1000 });
  const armProbe = { probeRef: 'winusb:1209:0001:ARM-BOARD', locator: 'winusb://1209:0001/ARM-BOARD', kind: 'winusb', serialNumber: 'ARM-BOARD' };
  await assert.rejects(() => claims.claimDevice({
    projectKey: 'project-u5', deviceId: 'arm-cortex-m:host:123', probe: armProbe, at: 10,
  }), (error) => error.code === 'session/validation-failed');
  const armClaimed = await claims.claimDevice({
    projectKey: 'project-u5', deviceId: 'arm-cortex-m:board-1_a.b', probe: armProbe, at: 11,
  });
  assert.equal(armClaimed.ok, true, JSON.stringify(armClaimed));
  assert.equal(armClaimed.claim.deviceId, 'arm-cortex-m:BOARD-1_A.B');
});
