import { test, after } from 'node:test';
import assert from 'node:assert/strict';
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
import { createDeviceClaimStore } from '../host/device-claim-store.js';
import { persistentTargetIdentity } from '../host/persistent-session-store.js';
import { targetDeviceIdProblem } from '../host/devsession-contract.js';
import { createOpenOcdFlashBackend } from '../host/flash-openocd-backend.js';
import { parseElfBuffer } from '../host/debug-elf.js';
import { tclScriptFor } from '../host/debug-openocd-adapter.js';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { actionHarness } from './action-harness.mjs';

const SWD_FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd-swd.mjs', import.meta.url));
const ESP_FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const U5_SERIAL = 'SN-U5-TEST-0001';
const U5_UID = '0123456789ABCDEF01234567';
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
});

function makeU5Adapter({ mode = 'normal', env = {}, ...options } = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [SWD_FIXTURE],
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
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
  const rdp1Regression = validateStm32U5A5AccessPolicy({
    operation: 'flash', rdpLevel: 'rdp1', trustZone: false, accessDomain: 'secure', allowRdp1Regression: true,
  });
  assert.equal(rdp1Regression.ok, true);
  assert.equal(rdp1Regression.value.writeAllowed, true);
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
    capabilities: { swd: true, jtag: true },
    serial: U5_SERIAL,
  };
  assert.equal(probeTargetCompatibilityProblem(descriptor, STM32U5A5_TARGET_PROFILE), null);
  const unknown = probeTargetCompatibilityProblem({ probeRef: 'probe-x' }, STM32U5A5_TARGET_PROFILE);
  assert.equal(unknown.reason, 'probe-profile-unknown');
  // 伪造 profileId + 错 transport/protocol/kind 必须拒绝；缺 capabilities 的 U5 探针不得由 id 合成能力。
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
    capabilities: { ...CMSIS_DAP_V2_PROBE_PROFILE.capabilities },
    vid: '1209',
    pid: '0001',
    serial: U5_SERIAL,
    serialNumber: U5_SERIAL,
    locator: `winusb://1209:0001/${U5_SERIAL}`,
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
  assert.equal(probed.value.probes[0].capabilities.swd, true);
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
    capabilities: { ...CMSIS_DAP_V2_PROBE_PROFILE.capabilities },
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
      { kind: 'memory', address: '0x20000000', length: 8, required: true },
      { kind: 'stack', depth: 4, required: false },
    ],
  });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  const snapshot = await serviceCall(harness, token, 'debug.inspect', {
    action: 'read', snapshotId: captured.value.snapshotId,
    items: [
      { kind: 'registers', names: ['pc', 'lr', 'sp'] },
      { kind: 'memory', address: '0x20000000', length: 8 },
    ],
  });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  assert.equal(snapshot.value.items[0].status, 'ok');
  assert.equal(snapshot.value.items[1].status, 'ok');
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
    capabilities: { ...CMSIS_DAP_V2_PROBE_PROFILE.capabilities },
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

  assert.equal(targetDeviceIdProblem('stm32u5a5:123456'), null);
  assert.notEqual(targetDeviceIdProblem('host:123456'), null);
  assert.equal(persistentTargetIdentity({ targetDeviceId: `stm32u5a5:${U5_UID.toLowerCase()}`, role: 'debug' }).objectKey, `serial:target:${deviceId}`);
  assert.equal(persistentTargetIdentity({ targetDeviceId: 'stm32u5a5:123456', role: 'debug' }).objectKey, 'serial:target:stm32u5a5:123456');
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
