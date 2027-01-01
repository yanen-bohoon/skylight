import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CMSIS_DAP_V2_PROBE_PROFILE,
  CMSIS_DAP_V2_PROTOCOL_CAPABILITIES,
  CMSIS_DAP_V2_SERIAL_PATTERN,
  ESP32S3_PROBE_PROFILE,
  ProbeRegistry,
  createCmsisDapV2ProbeProfile,
  createProbeRegistry,
  normalizeProbeDescriptor,
  probeTargetCompatibilityProblem,
} from '../host/probe-registry.js';
import { STM32U5A5_TARGET_PROFILE } from '../host/target-profile-registry.js';
import {
  bindCmsisDapV2Candidates,
  cmsisDapV2ProbeRefOf,
  createCmsisDapV2Provider,
  enumerateCmsisDapV2Probes,
  parseWinUsbDevicePath,
} from '../host/probe-cmsis-dap-v2.js';
import { parseWinUsbInterfacePath } from '../host/winusb-device-path.js';

const GUID = 'a5dcbf10-6530-11d2-901f-00c04fb951ed';
const OTHER_GUID = '11111111-2222-4333-8444-555555555555';
const INSTANCE = '7&1b84eadd&0&0000';
const SERIAL = 'SN-CMSIS-0001';
const OTHER_SERIAL = 'SN-CMSIS-0002';
const MODULE_PATH = fileURLToPath(new URL('../host/probe-cmsis-dap-v2.js', import.meta.url));

function winUsbPath({
  vid = '1209',
  pid = '0001',
  mi = '00',
  instance = INSTANCE,
  guid = GUID,
} = {}) {
  const miPart = mi === null || mi === undefined ? '' : `&mi_${mi}`;
  return `\\\\?\\usb#vid_${vid}&pid_${pid}${miPart}#${instance}#{${guid}}`;
}

function device(overrides = {}) {
  return {
    path: winUsbPath(),
    serialNumber: SERIAL,
    serialSource: 'usb-device-descriptor',
    serialStable: true,
    speed: 3,
    maxPacketSize: 512,
    ...overrides,
  };
}

function trustedProviderFor(raws) {
  return createCmsisDapV2Provider({ readDevices: () => raws });
}

function bindTrusted(raws, options) {
  return bindCmsisDapV2Candidates(trustedProviderFor(raws).listDevices(), options);
}

function enumerateTrusted(raws, options = {}) {
  return enumerateCmsisDapV2Probes({
    provider: createCmsisDapV2Provider({ readDevices: async () => raws }),
    ...options,
  });
}

function without(object, ...keys) {
  const copy = { ...object };
  for (const key of keys) delete copy[key];
  return copy;
}

function permutationsOf(items) {
  if (items.length <= 1) return [items];
  const result = [];
  for (let index = 0; index < items.length; index += 1) {
    const rest = [...items.slice(0, index), ...items.slice(index + 1)];
    for (const tail of permutationsOf(rest)) result.push([items[index], ...tail]);
  }
  return result;
}

function validDescriptor(overrides = {}) {
  return {
    probeRef: `winusb:1209:0001:${SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    vid: '1209',
    pid: '0001',
    serial: SERIAL,
    locator: winUsbPath(),
    interfaceNumber: '00',
    identitySource: 'usb-device-descriptor',
    ...overrides,
  };
}

test('parseWinUsbDevicePath：只接受标准 WinUSB 接口路径形态，严格拒绝伪造/不匹配路径', () => {
  const standard = parseWinUsbDevicePath(winUsbPath());
  assert.equal(standard.ok, true);
  assert.equal(standard.value.vendorId, '1209');
  assert.equal(standard.value.productId, '0001');
  assert.equal(standard.value.interfaceNumber, '00');
  assert.equal(standard.value.instanceId, INSTANCE);
  assert.equal(standard.value.interfaceGuid, GUID);
  assert.equal(standard.value.pathKey, `winusb:${standard.value.canonicalPath}`);
  assert.equal(standard.value.canonicalPath.startsWith('USB#VID_1209&PID_0001&MI_00#'), true);

  const rejected = [
    ['', 'winusb-path-invalid'],
    ['   ', 'winusb-path-invalid'],
    ['usb#vid_1209&pid_0001&mi_00#7&1&0&0000#{a5dcbf10-6530-11d2-901f-00c04fb951ed}', 'winusb-path-invalid'],
    [`\\\\?\\hid#vid_1209&pid_0001&mi_00#${INSTANCE}#{${GUID}}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#{not-a-guid}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_120g&pid_0001&mi_00#${INSTANCE}#{${GUID}}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_1209&pid_0001&mi_0#${INSTANCE}#{${GUID}}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#{${GUID}} `, 'winusb-path-invalid'],
    [` \\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#{${GUID}}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}\u0000#{${GUID}}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#extra#{${GUID}}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_1209&pid_0001&mi_00#${'a'.repeat(129)}#{${GUID}}`, 'winusb-path-invalid'],
    [`\\\\?\\usb#vid_1209&pid_0001&mi_00#${'a'.repeat(1100)}#{${GUID}}`, 'winusb-path-invalid'],
    [winUsbPath({ mi: null }), 'winusb-interface-required'],
    [winUsbPath({ mi: '01' }), 'winusb-interface-not-allowed'],
    [winUsbPath({ guid: OTHER_GUID }), 'winusb-interface-guid-not-allowed'],
    [winUsbPath({ instance: '..' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: '%2e%2e' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: '{x}' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: 'a:b' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: 'a;b' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: 'a=b' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: 'a,b' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: 'a.b' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: 'a%2fb' }), 'winusb-path-invalid'],
    [null, 'winusb-path-invalid'],
    [42, 'winusb-path-invalid'],
  ];
  for (const [value, reason] of rejected) {
    const parsed = parseWinUsbDevicePath(value);
    assert.equal(parsed.ok, false, JSON.stringify(value));
    assert.equal(parsed.error.code, 'probe/invalid-path', JSON.stringify(value));
    assert.equal(parsed.error.reason, reason, JSON.stringify(value));
  }

  for (const [path, reason] of [
    [winUsbPath({ guid: OTHER_GUID }), 'winusb-interface-guid-not-allowed'],
    [winUsbPath({ mi: null }), 'winusb-interface-required'],
    [winUsbPath({ mi: '01' }), 'winusb-interface-not-allowed'],
    [winUsbPath({ instance: '..' }), 'winusb-path-invalid'],
    [winUsbPath({ instance: '%2e%2e' }), 'winusb-path-invalid'],
  ]) {
    const bound = bindTrusted([device({ path })]);
    assert.deepEqual(bound.probes, [], path);
    assert.equal(bound.errors.length, 1, path);
    assert.equal(bound.errors[0].reason, reason, path);
  }

  const extendedProfile = createCmsisDapV2ProbeProfile({
    interfaceNumbers: ['01'],
    interfaceGuids: [OTHER_GUID],
  });
  const customPath = winUsbPath({ mi: '01', guid: OTHER_GUID });
  assert.equal(parseWinUsbDevicePath(customPath).ok, false, '标准 profile 不得接受非法 MI/GUID');
  const extended = parseWinUsbDevicePath(customPath, { profile: extendedProfile });
  assert.equal(extended.ok, true);
  assert.equal(extended.value.interfaceNumber, '01');
  assert.equal(extended.value.interfaceGuid, OTHER_GUID);
  assert.throws(() => parseWinUsbDevicePath(winUsbPath(), { profile: ESP32S3_PROBE_PROFILE }),
    (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-required');
});

test('CMSIS-DAP v2 标准 1209:0001 成功绑定：描述符不变量、物理身份与 provider 证据', async () => {
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.transport, 'winusb');
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.protocol, 'cmsis-dap-v2');
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.vendorId, '1209');
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.productId, '0001');
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.vidPidWhitelist, [{ vendorId: '1209', productId: '0001' }]);
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.serialPattern, CMSIS_DAP_V2_SERIAL_PATTERN);
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.protocolCapabilities, { swd: true, jtag: true });
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.capabilities, CMSIS_DAP_V2_PROBE_PROFILE.protocolCapabilities);
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.interfaceNumbers, ['00']);
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.interfaceGuids, [GUID]);
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.requiredUsbFacts, { speed: 3, maxPacketSize: 512 });
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.serialSources, ['usb-device-descriptor']);
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.requireStableSerial, true);
  assert.equal(CMSIS_DAP_V2_SERIAL_PATTERN.test(SERIAL), true);
  assert.equal(CMSIS_DAP_V2_SERIAL_PATTERN.test('SN CMSIS'), false);

  const providerCalls = [];
  const provider = createCmsisDapV2Provider({
    readDevices: async () => {
      providerCalls.push('list');
      return [device({ speed: 3, maxPacketSize: 512 })];
    },
  });
  const result = await enumerateCmsisDapV2Probes({ provider });
  assert.equal(providerCalls.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.failed, undefined);
  assert.deepEqual(result.errors, []);
  assert.equal(result.probes.length, 1);
  assert.equal(result.unrecognized, 0);
  assert.equal(result.filtered, 0);
  const probe = result.probes[0];
  assert.equal(probe.probeRef, `winusb:1209:0001:${SERIAL}`);
  assert.equal(probe.probeRef, cmsisDapV2ProbeRefOf({ vid: '1209', pid: '0001', serial: SERIAL }));
  assert.equal(probe.transport, 'winusb');
  assert.equal(probe.protocol, 'cmsis-dap-v2');
  assert.equal(probe.vid, '1209');
  assert.equal(probe.pid, '0001');
  assert.equal(probe.serial, SERIAL);
  assert.equal(probe.physicalId, `usb:1209:0001:${SERIAL}`);
  assert.equal(probe.locator, winUsbPath());
  assert.equal(probe.devicePath, winUsbPath());
  assert.equal(probe.interfaceNumber, '00');
  assert.equal(probe.identitySource, 'usb-device-descriptor');
  // 真实 reader 尚未读取 DAP_Info：描述符不得自动宣称 SWD+JTAG 已验证。
  assert.deepEqual(probe.verifiedCapabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.deepEqual(probe.capabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.equal(probe.capabilityVerification, 'unverified');
  assert.equal(probe.capabilitySource, null);
  assert.equal(Object.isFrozen(probe), true);
  assert.equal(Object.isFrozen(probe.capabilities), true);
  assert.equal(Object.isFrozen(probe.verifiedCapabilities), true);

  const descriptor = normalizeProbeDescriptor(validDescriptor(), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(descriptor.ok, true, JSON.stringify(descriptor));
  assert.equal(descriptor.value.physicalId, `usb:1209:0001:${SERIAL}`);
  assert.equal(descriptor.value.locator, winUsbPath());
  assert.equal(descriptor.value.interfaceNumber, '00');
  assert.deepEqual(descriptor.value.capabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.deepEqual(descriptor.value.verifiedCapabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.equal(descriptor.value.capabilityVerification, 'unverified');

  const registry = createProbeRegistry([], { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  registry.register(descriptor.value);
  assert.equal(registry.list().length, 1);
  assert.equal(normalizeProbeDescriptor(probe, { profile: CMSIS_DAP_V2_PROBE_PROFILE }).ok, true);
  assert.throws(() => registry.register(descriptor.value),
    (error) => error.code === 'probe/duplicate' && error.reason === 'duplicate-probe');
  assert.throws(() => registry.register(validDescriptor({ probeRef: 'winusb:1209:0001:other-ref' })),
    (error) => error.code === 'probe/identity-invalid' && error.reason === 'probe-ref-mismatch');
});

test('能力分离：SWD-only 假设备、标准设备 DAP_Info 与无 DAP_Info fail-closed 回归', () => {
  // 标准 1209:0001 假设备经 DAP_Info 报告 SWD+JTAG：能力已验证但仍保持原有物理绑定。
  const standard = bindTrusted([device({ dapInfo: { protocol: '2.1.1', caps: 0x03 } })]);
  assert.equal(standard.probes.length, 1, JSON.stringify(standard.errors));
  const standardProbe = standard.probes[0];
  assert.equal(standardProbe.probeRef, `winusb:1209:0001:${SERIAL}`);
  assert.equal(standardProbe.physicalId, `usb:1209:0001:${SERIAL}`);
  assert.deepEqual(standardProbe.verifiedCapabilities, { swd: true, jtag: true });
  assert.deepEqual(standardProbe.capabilities, { swd: true, jtag: true });
  assert.equal(standardProbe.capabilityVerification, 'verified');
  assert.equal(standardProbe.capabilitySource, 'dap-info');
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.protocolCapabilities, { swd: true, jtag: true });
  assert.equal(probeTargetCompatibilityProblem(standardProbe, STM32U5A5_TARGET_PROFILE), null);
  const normalizedStandard = normalizeProbeDescriptor(standardProbe, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(normalizedStandard.ok, true, JSON.stringify(normalizedStandard));
  assert.deepEqual(normalizedStandard.value.verifiedCapabilities, { swd: true, jtag: true });

  // SWD-only 假设备：DAP_Info 只报告 SWD，jtag 为 false 而非自动继承 profile 的允许能力。
  const swdOnly = bindTrusted([device({ dapInfo: { caps: '01' } })]);
  assert.equal(swdOnly.probes.length, 1, JSON.stringify(swdOnly.errors));
  const swdProbe = swdOnly.probes[0];
  assert.deepEqual(swdProbe.verifiedCapabilities, { swd: true, jtag: false });
  assert.equal(swdProbe.capabilityVerification, 'verified');
  assert.equal(swdProbe.capabilitySource, 'dap-info');
  assert.equal(probeTargetCompatibilityProblem(swdProbe, STM32U5A5_TARGET_PROFILE), null);
  const jtagRequiredTarget = {
    ...STM32U5A5_TARGET_PROFILE,
    debugBackend: {
      ...STM32U5A5_TARGET_PROFILE.debugBackend,
      requiredProbeCapabilities: Object.freeze({ jtag: true }),
    },
  };
  const jtagProblem = probeTargetCompatibilityProblem(swdProbe, jtagRequiredTarget);
  assert.equal(jtagProblem.code, 'device/unsupported');
  assert.equal(jtagProblem.reason, 'probe-capability-missing');
  assert.equal(jtagProblem.details.requiredCapability, 'jtag');

  // DAP_Info 对象形式同样可用。
  const objectForm = bindTrusted([device({ dapInfo: { capabilities: { swd: true, jtag: false } } })]);
  assert.equal(objectForm.probes.length, 1);
  assert.deepEqual(objectForm.probes[0].verifiedCapabilities, { swd: true, jtag: false });

  // 实测证据（verifiedCapabilities）同样可绑定，并保留来源。
  const measured = bindTrusted([device({
    verifiedCapabilities: { swd: true, jtag: false },
    capabilityVerification: 'verified',
    capabilitySource: 'measured',
  })]);
  assert.equal(measured.probes.length, 1, JSON.stringify(measured.errors));
  assert.deepEqual(measured.probes[0].verifiedCapabilities, { swd: true, jtag: false });
  assert.equal(measured.probes[0].capabilityVerification, 'verified');
  assert.equal(measured.probes[0].capabilitySource, 'measured');

  // 无 DAP_Info（真实 WinUSB reader 当前形态）：描述符显式 unverified/unknown 且物理绑定仍保留。
  const unverified = bindTrusted([device()]);
  assert.equal(unverified.probes.length, 1, JSON.stringify(unverified.errors));
  const unverifiedProbe = unverified.probes[0];
  assert.equal(unverifiedProbe.probeRef, `winusb:1209:0001:${SERIAL}`);
  assert.deepEqual(unverifiedProbe.verifiedCapabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.deepEqual(unverifiedProbe.capabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.equal(unverifiedProbe.capabilityVerification, 'unverified');
  assert.equal(unverifiedProbe.capabilitySource, null);
  const missing = probeTargetCompatibilityProblem(unverifiedProbe, STM32U5A5_TARGET_PROFILE);
  assert.equal(missing.code, 'device/unsupported');
  assert.equal(missing.reason, 'probe-capability-missing');
  assert.equal(missing.details.requiredCapability, 'swd');
  assert.equal(missing.details.capabilityVerification, 'unverified');
  const explicitNullDap = bindTrusted([device({ dapInfo: null })]);
  assert.deepEqual(explicitNullDap.probes[0].verifiedCapabilities, { swd: 'unknown', jtag: 'unknown' });
  assert.equal(explicitNullDap.probes[0].capabilityVerification, 'unverified');

  // 既有物理唯一绑定与冲突错误不变：重复路径仍拒绝。
  const duplicatePath = bindTrusted([device(), device({ serialNumber: OTHER_SERIAL })]);
  assert.deepEqual(duplicatePath.probes, []);
  assert.equal(duplicatePath.errors.length, 2);
  assert.equal(duplicatePath.errors[0].code, 'probe/ambiguous');
  assert.equal(duplicatePath.errors[0].reason, 'duplicate-winbus-path');
});

test('能力冲突：DAP_Info 越权位、证据互斥、状态矛盾与 profile 不允许能力均结构化拒绝', () => {
  const extraBits = bindTrusted([device({ dapInfo: { caps: 0x05 } })]);
  assert.deepEqual(extraBits.probes, []);
  assert.equal(extraBits.errors[0].code, 'probe/capability-conflict');
  assert.equal(extraBits.errors[0].reason, 'probe-capability-conflict');
  assert.equal(extraBits.errors[0].details.unsupportedBits, 0x04);

  const evidenceConflict = bindTrusted([
    device({ dapInfo: { caps: 0x01 }, verifiedCapabilities: { swd: true, jtag: true } }),
  ]);
  assert.deepEqual(evidenceConflict.probes, []);
  assert.equal(evidenceConflict.errors[0].code, 'probe/capability-conflict');
  assert.equal(evidenceConflict.errors[0].reason, 'probe-capability-conflict');
  assert.deepEqual(evidenceConflict.errors[0].details.fields, ['dapInfo', 'verifiedCapabilities']);

  const internalConflict = bindTrusted([
    device({ dapInfo: { caps: 0x01, capabilities: { swd: true, jtag: true } } }),
  ]);
  assert.deepEqual(internalConflict.probes, []);
  assert.equal(internalConflict.errors[0].reason, 'probe-capability-conflict');

  const capabilityNotAllowed = bindTrusted([
    device({ verifiedCapabilities: { swd: true, swo: true } }),
  ]);
  assert.deepEqual(capabilityNotAllowed.probes, []);
  assert.equal(capabilityNotAllowed.errors[0].code, 'probe/capability-conflict');

  const statusConflict = normalizeProbeDescriptor(validDescriptor({
    verifiedCapabilities: { swd: true, jtag: false },
    capabilityVerification: 'unverified',
    capabilitySource: 'dap-info',
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(statusConflict.ok, false);
  assert.equal(statusConflict.code, 'probe/capability-conflict');
  assert.equal(statusConflict.reason, 'probe-capability-conflict');

  const extraKeyDescriptor = normalizeProbeDescriptor(validDescriptor({
    verifiedCapabilities: { swd: true, jtag: false, swo: true },
    capabilityVerification: 'verified',
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(extraKeyDescriptor.ok, false);
  assert.equal(extraKeyDescriptor.code, 'probe/capability-conflict');

  const verifiedWithoutEvidence = normalizeProbeDescriptor(validDescriptor({
    capabilityVerification: 'verified',
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(verifiedWithoutEvidence.ok, false);
  assert.equal(verifiedWithoutEvidence.code, 'probe/capability-conflict');
});

test('配置化 VID/PID 白名单：单对/多对筛选生效，且白名单不降低序列号唯一性', () => {
  const customProfile = createCmsisDapV2ProbeProfile({ vendorId: 'c251', productId: 'f00a' });
  assert.deepEqual(customProfile.vidPidWhitelist, [{ vendorId: 'C251', productId: 'F00A' }]);
  const customPath = winUsbPath({ vid: 'c251', pid: 'f00a' });
  const customBound = bindTrusted([device({ path: customPath })], { profile: customProfile });
  assert.equal(customBound.ok, true);
  assert.equal(customBound.probes.length, 1);
  assert.equal(customBound.probes[0].vid, 'C251');
  assert.equal(customBound.probes[0].pid, 'F00A');
  assert.equal(customBound.probes[0].probeRef, `winusb:C251:F00A:${SERIAL}`);
  assert.equal(customBound.probes[0].physicalId, `usb:C251:F00A:${SERIAL}`);

  const filteredStandard = bindTrusted([device()], { profile: customProfile });
  assert.deepEqual(filteredStandard.probes, []);
  assert.deepEqual(filteredStandard.errors, []);
  assert.equal(filteredStandard.filtered, 1);
  assert.equal(filteredStandard.unrecognized, 1);

  const customRejectedByDefault = normalizeProbeDescriptor(validDescriptor({
    probeRef: 'winusb:C251:F00A:SN1',
    vid: 'c251',
    pid: 'f00a',
    locator: customPath,
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(customRejectedByDefault.ok, false);
  assert.equal(customRejectedByDefault.code, 'probe/unsupported-device');
  assert.equal(customRejectedByDefault.reason, 'unsupported-probe-identity');

  const multiProfile = createCmsisDapV2ProbeProfile({
    vidPidWhitelist: ['1209:0001', { vid: 'c251', pid: 'f00a' }, { vendorId: 'c251', productId: 'f00a' }],
  });
  assert.equal(multiProfile.vidPidWhitelist.length, 2);
  const multi = bindTrusted([
    device({ path: winUsbPath(), serialNumber: SERIAL }),
    device({ path: customPath, serialNumber: OTHER_SERIAL }),
    device({ path: winUsbPath({ vid: '1234', pid: '5678' }), serialNumber: 'SN-OTHER' }),
  ], { profile: multiProfile });
  assert.deepEqual(multi.probes.map((probe) => probe.probeRef).sort(), [
    `winusb:1209:0001:${SERIAL}`,
    `winusb:C251:F00A:${OTHER_SERIAL}`,
  ]);
  assert.deepEqual(multi.errors, []);
  assert.equal(multi.filtered, 1);
  assert.equal(multi.unrecognized, 1);

  const duplicateSerialAcrossWhitelist = bindTrusted([
    device({ path: winUsbPath(), serialNumber: SERIAL }),
    device({ path: customPath, serialNumber: SERIAL }),
  ], { profile: multiProfile });
  assert.deepEqual(duplicateSerialAcrossWhitelist.probes, []);
  assert.equal(duplicateSerialAcrossWhitelist.errors.length, 2);
  for (const error of duplicateSerialAcrossWhitelist.errors) {
    assert.equal(error.code, 'probe/ambiguous');
    assert.equal(error.reason, 'duplicate-serial-identity');
  }

  const filteredConflict = bindTrusted([
    device({ path: winUsbPath(), serialNumber: SERIAL }),
    device({ path: winUsbPath({ vid: '1234', pid: '5678' }), serialNumber: SERIAL }),
  ], { profile: multiProfile });
  assert.deepEqual(filteredConflict.probes, []);
  assert.equal(filteredConflict.errors.length, 2);
  assert.equal(filteredConflict.filtered, 0);
  for (const error of filteredConflict.errors) {
    assert.equal(error.code, 'probe/ambiguous');
    assert.equal(error.reason, 'duplicate-serial-identity');
  }
});

test('P1 完整候选集冲突：能力注入/身份不一致/序列号别名/非法格式/白名单外候选都参与冲突统计', () => {
  const aPath = winUsbPath({ instance: '7&a&0&0000' });
  const bPath = winUsbPath({ instance: '7&b&0&0000' });
  const a = device({ path: aPath, serialNumber: SERIAL });
  const variants = [
    ['dapInfo-invalid', device({ path: bPath, serialNumber: SERIAL, dapInfo: { caps: 'x' } }), 'probe/capability-evidence-invalid', 'dap-info-invalid'],
    ['caps', device({ path: bPath, serialNumber: SERIAL, caps: 'evil' }), 'probe/capability-injected', 'injected-probe-capability'],
    ['vid-mismatch', device({ path: bPath, serialNumber: SERIAL, vid: '1208' }), 'probe/identity-mismatch', 'winusb-identity-mismatch'],
    ['mi-mismatch', device({ path: bPath, serialNumber: SERIAL, interfaceNumber: 1 }), 'probe/identity-mismatch', 'winusb-identity-mismatch'],
    ['serial-alias-conflict', device({ path: bPath, serialNumber: SERIAL, serial: 'SN-OTHER-ALIAS' }), 'probe/identity-mismatch', 'serial-mismatch'],
    ['padded-serial', device({ path: bPath, serialNumber: ` ${SERIAL} ` }), 'probe/identity-incomplete', 'serial-invalid'],
    ['missing-source', device({ path: bPath, serialNumber: SERIAL, serialSource: undefined }), 'probe/identity-source-invalid', 'serial-source-missing'],
    ['invalid-usb-facts', device({ path: bPath, serialNumber: SERIAL, speed: 2 }), 'probe/hardware-facts-mismatch', 'usb-speed-mismatch'],
    ['illegal-path', device({ path: 'usb#bad', serialNumber: SERIAL }), 'probe/invalid-path', 'winusb-path-invalid'],
  ];
  for (const [label, b, bCode, bReason] of variants) {
    const result = bindTrusted([a, b]);
    assert.deepEqual(result.probes, [], label);
    assert.equal(result.errors.length, 2, label);
    assert.equal(result.unrecognized, 2, label);
    const aError = result.errors.find((error) => error.probeRef === `winusb:1209:0001:${SERIAL}`);
    assert.equal(aError?.code, 'probe/ambiguous', label);
    assert.equal(['multiple-interfaces-for-serial', 'duplicate-serial-identity'].includes(aError?.reason), true, label);
    const bError = result.errors.find((error) => error.probeRef === null || error.reason === bReason);
    assert.equal(bError?.reason, bReason, label);
    assert.equal(bError?.code, bCode, label);
    const reversed = bindTrusted([b, a]);
    assert.deepEqual(reversed.probes, [], `${label}:reversed`);
    assert.equal(reversed.errors.length, 2, `${label}:reversed`);
  }

  const lowercasePeer = bindTrusted([
    a,
    device({ path: bPath, serialNumber: SERIAL.toLowerCase() }),
  ]);
  assert.deepEqual(lowercasePeer.probes, []);
  assert.equal(lowercasePeer.errors.length, 2);
  for (const error of lowercasePeer.errors) {
    assert.equal(error.code, 'probe/ambiguous');
    assert.equal(error.reason, 'multiple-interfaces-for-serial');
  }

  const pathWithoutSerial = bindTrusted([
    a,
    without(device({ path: aPath }), 'serialNumber'),
  ]);
  assert.deepEqual(pathWithoutSerial.probes, []);
  assert.equal(pathWithoutSerial.errors.length, 2);
  assert.equal(pathWithoutSerial.errors.some((error) => error.reason === 'duplicate-winbus-path'), true);
  assert.equal(pathWithoutSerial.errors.some((error) => error.reason === 'serial-missing'), true);

  const customProfile = createCmsisDapV2ProbeProfile({ vidPidWhitelist: ['1209:0001', 'c251:f00a'] });
  const filteredPeer = bindTrusted([
    device({ path: winUsbPath(), serialNumber: SERIAL }),
    device({ path: winUsbPath({ vid: 'c251', pid: 'f00a' }), serialNumber: SERIAL }),
  ], { profile: customProfile });
  assert.deepEqual(filteredPeer.probes, []);
  assert.equal(filteredPeer.errors.length, 2);
  for (const error of filteredPeer.errors) {
    assert.equal(error.code, 'probe/ambiguous');
    assert.equal(error.reason, 'duplicate-serial-identity');
  }
});

test('P1-2 路径别名冲突/非字符串字段：所有暴露的可解析路径键都进入冲突统计', () => {
  const p1 = winUsbPath({ instance: '7&a&0&0000' });
  const p2 = winUsbPath({ instance: '7&b&0&0100' });
  const a = device({ path: p1, serialNumber: 'SN-A' });

  const conflictB = device({ path: p1, devicePath: p2, serialNumber: 'SN-B' });
  const conflictResult = bindTrusted([a, conflictB]);
  assert.deepEqual(conflictResult.probes, []);
  assert.equal(conflictResult.errors.length, 2);
  const aConflict = conflictResult.errors.find((error) => error.reason === 'duplicate-winbus-path');
  const bConflict = conflictResult.errors.find((error) => error.reason === 'winusb-path-conflict');
  assert.equal(aConflict?.code, 'probe/ambiguous');
  assert.equal(bConflict?.code, 'probe/invalid-path');

  const invalidB = device({ path: p1, devicePath: 42, serialNumber: 'SN-B' });
  const invalidResult = bindTrusted([a, invalidB]);
  assert.deepEqual(invalidResult.probes, []);
  assert.equal(invalidResult.errors.length, 2);
  assert.equal(invalidResult.errors.some((error) => error.reason === 'duplicate-winbus-path'), true);
  assert.equal(invalidResult.errors.some((error) => error.reason === 'winusb-path-invalid'), true);

  const locatorConflictB = device({ path: p1, locator: p2, serialNumber: 'SN-B' });
  const locatorResult = bindTrusted([a, locatorConflictB]);
  assert.deepEqual(locatorResult.probes, []);
  assert.equal(locatorResult.errors.some((error) => error.reason === 'duplicate-winbus-path'), true);
  assert.equal(locatorResult.errors.some((error) => error.reason === 'winusb-path-conflict'), true);

  const c = device({ path: p2, serialNumber: 'SN-C' });
  const triple = bindTrusted([a, conflictB, c]);
  assert.deepEqual(triple.probes, []);
  assert.equal(triple.errors.length, 3);
  assert.equal(triple.errors.filter((error) => error.reason === 'duplicate-winbus-path').length, 2);
  assert.equal(triple.errors.filter((error) => error.reason === 'winusb-path-conflict').length, 1);

  const onlyP2InvalidAlias = device({ path: p2, devicePath: 42, serialNumber: 'SN-D' });
  const independent = bindTrusted([a, onlyP2InvalidAlias]);
  assert.deepEqual(independent.probes.map((probe) => probe.probeRef), ['winusb:1209:0001:SN-A']);
  assert.equal(independent.errors.length, 1);
  assert.equal(independent.errors[0].reason, 'winusb-path-invalid');
});

test('缺序列号/非法序列号/序列号来源与稳定性证据拒绝：仅路径实例段不能冒充序列号', async () => {
  const missingSerial = bindTrusted([without(device(), 'serialNumber')]);
  assert.deepEqual(missingSerial.probes, []);
  assert.equal(missingSerial.errors.length, 1);
  assert.equal(missingSerial.errors[0].code, 'probe/identity-incomplete');
  assert.equal(missingSerial.errors[0].reason, 'serial-missing');

  const instanceLikeSerial = bindTrusted([without(device({ path: winUsbPath({ instance: SERIAL }) }), 'serialNumber')]);
  assert.deepEqual(instanceLikeSerial.probes, []);
  assert.equal(instanceLikeSerial.errors[0].reason, 'serial-missing');

  for (const serialNumber of ['', '   ', null, undefined]) {
    const result = bindTrusted([device({ serialNumber })]);
    assert.deepEqual(result.probes, [], String(serialNumber));
    assert.equal(result.errors[0].reason, 'serial-missing', String(serialNumber));
  }
  for (const serialNumber of [' SN-TRIM', 'SN-TRIM ', 'SN WITH SPACE', 'SN/SLASH', 'SN#HASH', 'A'.repeat(129), 'SN\u0000X']) {
    const result = bindTrusted([device({ serialNumber })]);
    assert.deepEqual(result.probes, [], JSON.stringify(serialNumber));
    assert.equal(result.errors[0].code, 'probe/identity-incomplete', JSON.stringify(serialNumber));
    assert.equal(result.errors[0].reason, 'serial-invalid', JSON.stringify(serialNumber));
  }
  const conflict = bindTrusted([device({ serial: SERIAL, serialNumber: OTHER_SERIAL })]);
  assert.deepEqual(conflict.probes, []);
  assert.equal(conflict.errors[0].code, 'probe/identity-mismatch');
  assert.equal(conflict.errors[0].reason, 'serial-mismatch');

  const sourceCases = [
    [without(device(), 'serialSource'), 'serial-source-missing'],
    [device({ serialSource: '' }), 'serial-source-missing'],
    [device({ serialSource: 'provider-claim' }), 'serial-source-invalid'],
    [device({ serialSource: 42 }), 'serial-source-invalid'],
    [without(device(), 'serialStable'), 'serial-unstable'],
    [device({ serialStable: false }), 'serial-unstable'],
    [device({ serialStable: 'true' }), 'serial-unstable'],
  ];
  for (const [candidate, reason] of sourceCases) {
    const result = bindTrusted([candidate]);
    assert.deepEqual(result.probes, [], reason);
    assert.equal(result.errors[0].code, 'probe/identity-source-invalid', reason);
    assert.equal(result.errors[0].reason, reason);
  }
  // R-P2-3：移除路径实例片段启发式；合法序列号等于/包含/不包含实例段均由受信封存证据接受。
  const fragmentEquality = bindTrusted([
    device({ path: winUsbPath({ instance: 'SNFRAGMENT1' }), serialNumber: 'SNFRAGMENT1' }),
  ]);
  assert.equal(fragmentEquality.probes.length, 1);
  assert.equal(fragmentEquality.errors.length, 0);
  const fragmentSubstring = bindTrusted([device({ serialNumber: '1B84EADD' })]);
  assert.equal(fragmentSubstring.probes.length, 1);
  assert.equal(fragmentSubstring.errors.length, 0);
  const fragmentPrefix = bindTrusted([device({ serialNumber: 'SN-1B84EADD' })]);
  assert.equal(fragmentPrefix.probes.length, 1);
  assert.equal(fragmentPrefix.errors.length, 0);
  const fragmentShort = bindTrusted([device({ serialNumber: '7' })]);
  assert.equal(fragmentShort.probes.length, 1);
  assert.equal(fragmentShort.errors.length, 0);
  // 同样的自报值若未受 provider 封存，仍被未受信证据边界拒绝。
  const forgedFragment = bindCmsisDapV2Candidates([
    device({ path: winUsbPath({ instance: 'SNFRAGMENT1' }), serialNumber: 'SNFRAGMENT1' }),
  ]);
  assert.deepEqual(forgedFragment.probes, []);
  assert.equal(forgedFragment.errors[0].code, 'probe/evidence-untrusted');
  assert.equal(forgedFragment.errors[0].reason, 'provider-evidence-untrusted');

  const paddedDescriptor = normalizeProbeDescriptor(validDescriptor({ serial: ` ${SERIAL} ` }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(paddedDescriptor.ok, false);
  assert.equal(paddedDescriptor.reason, 'probe-identity-incomplete');

  const enumerated = await enumerateTrusted([without(device(), 'serialNumber')]);
  assert.equal(enumerated.ok, true);
  assert.deepEqual(enumerated.probes, []);
  assert.equal(enumerated.errors[0].reason, 'serial-missing');
});

test('硬件事实契约：speed/maxPacketSize 缺失或不匹配 fail closed，显式配置 profile 才可覆盖', () => {
  const missingSpeed = bindTrusted([without(device(), 'speed')]);
  assert.deepEqual(missingSpeed.probes, []);
  assert.equal(missingSpeed.errors[0].code, 'probe/hardware-facts-mismatch');
  assert.equal(missingSpeed.errors[0].reason, 'usb-facts-missing');

  const missingMps = bindTrusted([without(device(), 'maxPacketSize')]);
  assert.deepEqual(missingMps.probes, []);
  assert.equal(missingMps.errors[0].reason, 'usb-facts-missing');

  const mismatchCases = [
    [device({ speed: 2 }), 'usb-speed-mismatch'],
    [device({ speed: '3' }), 'usb-speed-mismatch'],
    [device({ speed: null }), 'usb-speed-mismatch'],
    [device({ maxPacketSize: 64 }), 'usb-mps-mismatch'],
    [device({ maxPacketSize: '512' }), 'usb-mps-mismatch'],
    [device({ maxPacketSize: 0 }), 'usb-mps-mismatch'],
  ];
  for (const [candidate, reason] of mismatchCases) {
    const result = bindTrusted([candidate]);
    assert.deepEqual(result.probes, [], reason);
    assert.equal(result.errors[0].code, 'probe/hardware-facts-mismatch', reason);
    assert.equal(result.errors[0].reason, reason);
  }

  const fullSpeedProfile = createCmsisDapV2ProbeProfile({
    vendorId: '1209',
    productId: '0001',
    requiredUsbFacts: { speed: 2, maxPacketSize: 64 },
  });
  assert.equal(bindTrusted([device()], { profile: fullSpeedProfile }).probes.length, 0);
  assert.equal(bindTrusted([device({ speed: 2, maxPacketSize: 64 })], { profile: fullSpeedProfile }).probes.length, 1);
});

test('能力字段注入校验：全部能力字段检查，仅唯一且与 profile 完全一致的 capabilities 透传', () => {
  for (const injected of [
    { capabilities: { swd: false, jtag: false } },
    { capabilities: { swd: true, jtag: true } },
    { caps: '0100' },
    { protocolVersion: '2.1.1' },
    { features: ['swd'] },
    { capabilities: { swd: true, jtag: true }, caps: 'evil' },
    { capabilities: { swd: true, jtag: true }, dapInfo: { caps: 0x03 }, protocolVersion: '2.1.1' },
  ]) {
    const result = bindTrusted([device(injected)]);
    assert.deepEqual(result.probes, [], JSON.stringify(injected));
    assert.equal(result.errors.length, 1, JSON.stringify(injected));
    assert.equal(result.errors[0].code, 'probe/capability-injected', JSON.stringify(injected));
    assert.equal(result.errors[0].reason, 'injected-probe-capability', JSON.stringify(injected));
  }
  const multiField = bindTrusted([
    device({ capabilities: { swd: true, jtag: true }, caps: 'evil' }),
  ]);
  assert.deepEqual(multiField.errors[0].details.fields, ['capabilities', 'caps']);
  const unknownCandidateField = bindTrusted([device({ capabilityFlags: { swd: true } })]);
  assert.deepEqual(unknownCandidateField.probes, []);
  assert.equal(unknownCandidateField.errors[0].code, 'probe/invalid');
  assert.equal(unknownCandidateField.errors[0].reason, 'invalid-candidate-field');
  assert.equal(unknownCandidateField.errors[0].details.field, 'capabilityFlags');

  // descriptor 不得仅凭 capabilities 自动宣称设备已验证 SWD+JTAG。
  const claimedCapabilities = normalizeProbeDescriptor(validDescriptor({
    capabilities: { swd: true, jtag: true },
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(claimedCapabilities.ok, false);
  assert.equal(claimedCapabilities.code, 'probe/capability-injected');
  assert.equal(claimedCapabilities.reason, 'injected-probe-capability');

  // 枚举输出携带 verifiedCapabilities 时，capabilities 只能作为其同值镜像透传。
  const verifiedMirror = normalizeProbeDescriptor(validDescriptor({
    capabilities: { swd: true, jtag: false },
    verifiedCapabilities: { swd: true, jtag: false },
    capabilityVerification: 'verified',
    capabilitySource: 'dap-info',
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(verifiedMirror.ok, true, JSON.stringify(verifiedMirror));
  assert.deepEqual(verifiedMirror.value.verifiedCapabilities, { swd: true, jtag: false });
  assert.deepEqual(verifiedMirror.value.capabilities, { swd: true, jtag: false });
  assert.equal(verifiedMirror.value.capabilityVerification, 'verified');
  assert.equal(verifiedMirror.value.capabilitySource, 'dap-info');
  const conflictingMirror = normalizeProbeDescriptor(validDescriptor({
    capabilities: { swd: true, jtag: true },
    verifiedCapabilities: { swd: true, jtag: false },
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(conflictingMirror.ok, false);
  assert.equal(conflictingMirror.code, 'probe/capability-conflict');
  assert.equal(conflictingMirror.reason, 'probe-capability-conflict');

  for (const extra of [
    { capabilities: { swd: true, jtag: true }, caps: 'evil' },
    { capabilities: { swd: true, jtag: true }, dapInfo: { caps: 0x03 } },
    { capabilities: { swd: true, jtag: true }, protocolVersion: '2.1.1' },
    { capabilities: { swd: false, jtag: false } },
    { caps: '0100' },
    { dapInfo: { protocol: '2.1.1', caps: '0100' } },
  ]) {
    const checked = normalizeProbeDescriptor(validDescriptor(extra), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
    assert.equal(checked.ok, false, JSON.stringify(extra));
    assert.equal(checked.code, 'probe/capability-injected', JSON.stringify(extra));
    assert.equal(checked.reason, 'injected-probe-capability', JSON.stringify(extra));
  }
  const unknownField = normalizeProbeDescriptor(validDescriptor({ capabilityFlags: { swd: true } }), {
    profile: CMSIS_DAP_V2_PROBE_PROFILE,
  });
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.code, 'probe/invalid');
  assert.equal(unknownField.reason, 'invalid-descriptor-field');
});

test('profile 安全约束：绑定/枚举强制 winusb+cmsis-dap-v2 与拒绝能力注入开关', async () => {
  assert.throws(() => bindTrusted([device()], { profile: ESP32S3_PROBE_PROFILE }),
    (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-required');
  assert.throws(() => bindTrusted([device()], {
    profile: { ...CMSIS_DAP_V2_PROBE_PROFILE, rejectInjectedCapabilities: false },
  }), (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-unsafe');
  for (const broken of [
    { ...CMSIS_DAP_V2_PROBE_PROFILE, interfaceNumbers: [] },
    { ...CMSIS_DAP_V2_PROBE_PROFILE, interfaceGuids: [] },
    { ...CMSIS_DAP_V2_PROBE_PROFILE, requiredUsbFacts: { speed: 3 } },
    { ...CMSIS_DAP_V2_PROBE_PROFILE, requireStableSerial: false },
    { ...CMSIS_DAP_V2_PROBE_PROFILE, serialSources: [] },
  ]) {
    assert.throws(() => bindTrusted([device()], { profile: broken }),
      (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-invalid');
  }
  assert.throws(() => new ProbeRegistry([], {
    profile: { ...CMSIS_DAP_V2_PROBE_PROFILE, rejectInjectedCapabilities: false },
  }), (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-unsafe');

  const tampered = { ...CMSIS_DAP_V2_PROBE_PROFILE, rejectInjectedCapabilities: false };
  const enumeratedTampered = await enumerateTrusted([device({ caps: 'evil' })], { profile: tampered });
  assert.equal(enumeratedTampered.ok, false);
  assert.equal(enumeratedTampered.failed, true);
  assert.deepEqual(enumeratedTampered.probes, []);
  assert.equal(enumeratedTampered.errors[0].code, 'probe/invalid-profile');
  assert.equal(enumeratedTampered.errors[0].reason, 'cmsis-profile-unsafe');

  const enumeratedEsp = await enumerateTrusted([device()], { profile: ESP32S3_PROBE_PROFILE });
  assert.equal(enumeratedEsp.ok, false);
  assert.equal(enumeratedEsp.errors[0].reason, 'cmsis-profile-required');
});

test('profile 工厂 fail-closed：仅接受 plain object，拒绝混用/别名冲突/非法值并结构化报错', () => {
  for (const bad of [null, 'c251:f00a', 42, true, [], () => {}]) {
    assert.throws(() => createCmsisDapV2ProbeProfile(bad),
      (error) => error.code === 'probe/invalid-profile-config' && error.reason === 'invalid-options',
      String(bad));
  }
  const configCases = [
    [{ unknown: 1 }, 'unknown-option'],
    [{ rejectInjectedCapabilities: false }, 'unknown-option'],
    [{ vendorId: '1209', productId: '0001', vidPidWhitelist: ['1209:0001'] }, 'mixed-vid-pid-config'],
    [{ vid: '1209', pid: '0001', vidPidWhitelist: ['1209:0001'] }, 'mixed-vid-pid-config'],
    [{ vendorId: '1209', vid: '1209', productId: '0001' }, 'alias-conflict'],
    [{ vendorId: '1209', productId: '0001', pid: '0001' }, 'alias-conflict'],
    [{ vendorId: '1209', pid: '0001' }, 'alias-conflict'],
    [{ vendorId: '1209' }, 'incomplete-vid-pid'],
    [{ vendorId: ' 1209 ', productId: '0001' }, 'invalid-vid-pid'],
    [{ vendorId: '120g', productId: '0001' }, 'invalid-vid-pid'],
    [{ vendorId: 1209, productId: '0001' }, 'invalid-vid-pid'],
    [{ vidPidWhitelist: [] }, 'invalid-whitelist'],
    [{ vidPidWhitelist: ['1209'] }, 'invalid-vid-pid'],
    [{ vidPidWhitelist: [' 1209:0001'] }, 'invalid-vid-pid'],
    [{ vidPidWhitelist: [{ vendorId: '1209' }] }, 'incomplete-vid-pid'],
    [{ vidPidWhitelist: [{ vendorId: '1209', vid: '1209', productId: '0001' }] }, 'alias-conflict'],
    [{ vidPidWhitelist: [42] }, 'invalid-vid-pid'],
    [{ interfaceNumbers: [] }, 'invalid-interface-numbers'],
    [{ interfaceNumbers: ['0'] }, 'invalid-interface-numbers'],
    [{ interfaceNumbers: [' 00'] }, 'invalid-interface-numbers'],
    [{ interfaceGuids: [] }, 'invalid-interface-guids'],
    [{ interfaceGuids: ['{a5dcbf10-6530-11d2-901f-00c04fb951ed}'] }, 'invalid-interface-guids'],
    [{ requiredUsbFacts: null }, 'invalid-usb-facts'],
    [{ requiredUsbFacts: { speed: 3 } }, 'invalid-usb-facts'],
    [{ requiredUsbFacts: { speed: 3, maxPacketSize: 512, extra: 1 } }, 'invalid-usb-facts'],
  ];
  for (const [options, reason] of configCases) {
    assert.throws(() => createCmsisDapV2ProbeProfile(options),
      (error) => error.code === 'probe/invalid-profile-config' && error.reason === reason,
      JSON.stringify(options));
  }

  const shortAlias = createCmsisDapV2ProbeProfile({ vid: '1209', pid: '0001' });
  assert.deepEqual(shortAlias.vidPidWhitelist, [{ vendorId: '1209', productId: '0001' }]);
  const manual = {
    ...CMSIS_DAP_V2_PROBE_PROFILE,
    vidPidWhitelist: [{ vid: '1209', pid: '0001' }],
  };
  const manualRegistry = new ProbeRegistry([], { profile: manual });
  manualRegistry.register(validDescriptor());
  assert.equal(manualRegistry.list().length, 1);
  assert.equal(manualRegistry.list()[0].probeRef, `winusb:1209:0001:${SERIAL}`);
  assert.throws(() => new ProbeRegistry([], {
    profile: { ...CMSIS_DAP_V2_PROBE_PROFILE, vidPidWhitelist: [{ vendorId: ' 1209 ', productId: '0001' }] },
  }), (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-invalid');
});

test('descriptor 公开入口不变量：伪造 probeRef/locator/MI/physicalId/identitySource 一律拒绝', () => {
  const registry = createProbeRegistry([], { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  registry.register(validDescriptor());
  assert.equal(registry.list()[0].probeRef, `winusb:1209:0001:${SERIAL}`);

  const forgedCases = [
    [validDescriptor({ probeRef: 'totally-forged-ref' }), 'probe/identity-invalid', 'probe-ref-mismatch'],
    [validDescriptor({ locator: 'not-winUsb' }), 'probe/invalid-path', 'winusb-path-invalid'],
    [without(validDescriptor(), 'locator'), 'probe/invalid-path', 'winusb-path-missing'],
    [validDescriptor({ locator: winUsbPath({ guid: OTHER_GUID }) }), 'probe/invalid-path', 'winusb-interface-guid-not-allowed'],
    [validDescriptor({ locator: winUsbPath({ mi: '01' }), interfaceNumber: '01' }), 'probe/invalid-path', 'winusb-interface-not-allowed'],
    [validDescriptor({ locator: winUsbPath({ instance: '..' }) }), 'probe/invalid-path', 'winusb-path-invalid'],
    [validDescriptor({ locator: winUsbPath({ vid: '1208' }) }), 'probe/identity-mismatch', 'locator-identity-mismatch'],
    [validDescriptor({ devicePath: winUsbPath({ instance: '7&b&0&0000' }) }), 'probe/invalid-path', 'winusb-path-conflict'],
    [validDescriptor({ interfaceNumber: '01' }), 'probe/identity-mismatch', 'winusb-interface-mismatch'],
    [validDescriptor({ physicalId: `usb:1209:0001:${OTHER_SERIAL}` }), 'probe/identity-mismatch', 'physical-id-mismatch'],
    [validDescriptor({ identitySource: 'winusb-serial-number' }), 'probe/identity-invalid', 'identity-source-invalid'],
    [validDescriptor({ mac: SERIAL }), 'probe/invalid', 'invalid-descriptor-field'],
    [validDescriptor({ vid: '1209', vendorId: '1208' }), 'probe/identity-mismatch', 'descriptor-alias-conflict'],
    [validDescriptor({ serial: SERIAL, serialNumber: OTHER_SERIAL }), 'probe/identity-mismatch', 'descriptor-alias-conflict'],
  ];
  for (const [input, code, reason] of forgedCases) {
    const checked = normalizeProbeDescriptor(input, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
    assert.equal(checked.ok, false, JSON.stringify(input));
    assert.equal(checked.code, code, JSON.stringify(input));
    assert.equal(checked.reason, reason, JSON.stringify(input));
    assert.throws(() => registry.register(input),
      (error) => error.code === code && error.reason === reason, JSON.stringify(input));
  }

  const extendedProfile = createCmsisDapV2ProbeProfile({ interfaceNumbers: ['01'], interfaceGuids: [OTHER_GUID] });
  const extendedRegistry = createProbeRegistry([], { profile: extendedProfile });
  extendedRegistry.register(validDescriptor({
    locator: winUsbPath({ mi: '01', guid: OTHER_GUID }),
    interfaceNumber: '01',
  }));
  assert.equal(extendedRegistry.list().length, 1);
});

test('provider 枚举边界与受信证据：裸 provider/裸自报对象拒绝，对象/函数 provider 仅接受工厂封存', async () => {
  const noProvider = await enumerateCmsisDapV2Probes();
  assert.equal(noProvider.ok, false);
  assert.equal(noProvider.failed, true);
  assert.deepEqual(noProvider.probes, []);
  assert.equal(noProvider.errors[0].code, 'probe/enumeration-unavailable');
  assert.equal(noProvider.errors[0].reason, 'winusb-enumeration-provider-missing');

  const trusted = createCmsisDapV2Provider({ readDevices: async () => [device()] });
  const providerObject = await enumerateCmsisDapV2Probes({ provider: trusted });
  assert.equal(providerObject.ok, true);
  assert.equal(providerObject.probes.length, 1);
  assert.equal(providerObject.probes[0].probeRef, `winusb:1209:0001:${SERIAL}`);

  const listDevicesViaProvider = await enumerateCmsisDapV2Probes({ provider: trusted.listDevices });
  assert.equal(listDevicesViaProvider.ok, true);
  assert.equal(listDevicesViaProvider.probes.length, 1);

  const listDevicesDirect = await enumerateCmsisDapV2Probes({ listDevices: trusted.listDevices });
  assert.equal(listDevicesDirect.ok, true);
  assert.equal(listDevicesDirect.probes.length, 1);

  // 裸 provider 函数/对象/函数属性/复制对象均不被信任。
  for (const rawProvider of [
    async () => [device()],
    { listDevices: async () => [device()] },
    { listDevices: trusted.listDevices },
    {},
  ]) {
    const result = await enumerateCmsisDapV2Probes({ provider: rawProvider });
    assert.equal(result.ok, false, String(rawProvider));
    assert.equal(result.failed, true);
    assert.equal(result.errors[0].reason, 'winusb-enumeration-provider-untrusted', String(rawProvider));
  }
  const rawList = await enumerateCmsisDapV2Probes({ listDevices: async () => [device()] });
  assert.equal(rawList.ok, false);
  assert.equal(rawList.errors[0].reason, 'winusb-enumeration-provider-untrusted');

  // R-P2-2：裸候选自报 serialSource/serialStable/speed/maxPacketSize/capabilities 等不能绑定。
  const forgedDirect = bindCmsisDapV2Candidates([device()]);
  assert.deepEqual(forgedDirect.probes, []);
  assert.equal(forgedDirect.errors.length, 1);
  assert.equal(forgedDirect.errors[0].code, 'probe/evidence-untrusted');
  assert.equal(forgedDirect.errors[0].reason, 'provider-evidence-untrusted');
  const forgedCopy = bindCmsisDapV2Candidates([{ ...device() }]);
  assert.equal(forgedCopy.errors[0].reason, 'provider-evidence-untrusted');
  // 即使自报值看起来完整且合法，也不产生绑定。
  for (const forged of [
    device({ serialSource: 'usb-device-descriptor', serialStable: true, speed: 3, maxPacketSize: 512 }),
    device({ serialNumber: '1B84EADD' }),
    device({ path: winUsbPath({ instance: 'SNFRAGMENT1' }), serialNumber: 'SNFRAGMENT1' }),
  ]) {
    const result = bindCmsisDapV2Candidates([forged]);
    assert.deepEqual(result.probes, []);
    assert.equal(result.errors[0].reason, 'provider-evidence-untrusted');
  }

  const bothProviders = await enumerateCmsisDapV2Probes({
    listDevices: trusted.listDevices,
    provider: trusted,
  });
  assert.equal(bothProviders.ok, false);
  assert.equal(bothProviders.errors[0].reason, 'winusb-enumeration-provider-conflict');

  for (const options of [
    { listDevices: 42 },
    { provider: 42 },
  ]) {
    const result = await enumerateCmsisDapV2Probes(options);
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(result.errors[0].reason, 'winusb-enumeration-provider-invalid', JSON.stringify(options));
  }

  const nullOptions = await enumerateCmsisDapV2Probes(null);
  assert.equal(nullOptions.ok, false);
  assert.equal(nullOptions.errors[0].reason, 'winusb-enumeration-options-invalid');
  assert.throws(() => bindTrusted([], null),
    (error) => error.code === 'probe/invalid' && error.reason === 'invalid-options');

  const providerFailure = await enumerateCmsisDapV2Probes({
    provider: createCmsisDapV2Provider({
      readDevices: async () => { throw new Error('provider offline'); },
    }),
  });
  assert.equal(providerFailure.ok, false);
  assert.equal(providerFailure.failed, true);
  assert.equal(providerFailure.errors[0].reason, 'winusb-enumeration-failed');
  assert.equal(providerFailure.errors[0].message.includes('provider offline'), true);

  for (const value of [{ devices: [] }, null, 'devices', 42]) {
    const invalidResponse = await enumerateTrusted(value);
    assert.equal(invalidResponse.ok, false, JSON.stringify(value));
    assert.equal(invalidResponse.errors[0].reason, 'winusb-enumeration-invalid-response', JSON.stringify(value));
  }

  const sparse = new Array(2);
  sparse[0] = device();
  assert.throws(() => bindTrusted(sparse),
    (error) => error.code === 'probe/invalid' && error.reason === 'candidates-sparse');
  const sparseResult = await enumerateTrusted(sparse);
  assert.equal(sparseResult.ok, false);
  assert.equal(sparseResult.failed, true);
  assert.equal(sparseResult.errors[0].reason, 'candidates-sparse');

  const throwingCandidate = {};
  Object.defineProperty(throwingCandidate, 'path', {
    enumerable: true,
    get() { throw new Error('getter exploded'); },
  });
  const getterResult = await enumerateTrusted([throwingCandidate, device()]);
  assert.equal(getterResult.ok, true);
  assert.deepEqual(getterResult.probes.map((probe) => probe.probeRef), [`winusb:1209:0001:${SERIAL}`]);
  assert.equal(getterResult.errors.length, 1);
  assert.equal(getterResult.errors[0].code, 'probe/invalid');
  assert.equal(getterResult.errors[0].reason, 'candidate-read-failed');

  const nonObjects = await enumerateTrusted([null, 'device', device()]);
  assert.equal(nonObjects.probes.length, 1);
  assert.equal(nonObjects.errors.length, 2);
  for (const error of nonObjects.errors) {
    assert.equal(error.code, 'probe/invalid');
    assert.equal(error.reason, 'invalid-descriptor');
  }
});

test('遍历顺序无关：完整候选集冲突统计在任意顺序下一致，独立唯一设备始终保留', () => {
  const unique = device({ path: winUsbPath({ instance: '7&u&0&0000' }), serialNumber: 'SN-UNIQUE-A' });
  const validPeer = device({ path: winUsbPath({ instance: '7&p1&0&0000' }), serialNumber: 'SN-P' });
  const injectedPeer = device({
    path: winUsbPath({ instance: '7&p2&0&0000' }),
    serialNumber: 'SN-P',
    caps: 'evil',
  });
  const duplicatePath = [
    device({ path: winUsbPath({ instance: '7&b&0&0000' }), serialNumber: 'SN-DUP-B1' }),
    device({ path: winUsbPath({ instance: '7&b&0&0000' }), serialNumber: 'SN-DUP-B2' }),
  ];
  const all = [unique, validPeer, injectedPeer, ...duplicatePath];
  let checked = 0;
  for (const order of permutationsOf(all)) {
    const result = bindTrusted(order);
    assert.deepEqual(result.probes.map((probe) => probe.probeRef), ['winusb:1209:0001:SN-UNIQUE-A']);
    assert.equal(result.unrecognized, 4);
    assert.equal(result.errors.length, 4);
    assert.deepEqual(result.errors.map((error) => error.reason).sort(), [
      'duplicate-winbus-path',
      'duplicate-winbus-path',
      'injected-probe-capability',
      'multiple-interfaces-for-serial',
    ]);
    checked += 1;
  }
  assert.equal(checked, 120);

  const sameSerialMultiPath = [
    device({ path: winUsbPath({ mi: '00', instance: '7&c1&0&0000' }), serialNumber: 'SN-MULTI-C' }),
    device({ path: winUsbPath({ mi: '00', instance: '7&c2&0&0000' }), serialNumber: 'SN-MULTI-C' }),
  ];
  for (const order of permutationsOf([unique, ...sameSerialMultiPath])) {
    const result = bindTrusted(order);
    assert.deepEqual(result.probes.map((probe) => probe.probeRef), ['winusb:1209:0001:SN-UNIQUE-A']);
    assert.equal(result.errors.length, 2);
    assert.deepEqual(result.errors.map((error) => error.reason).sort(), [
      'multiple-interfaces-for-serial',
      'multiple-interfaces-for-serial',
    ]);
  }
});

test('R-P2-1 getter 异常不清空已提取证据：同序列号/同路径冲突仍使对端候选被拒绝', () => {
  const aPath = winUsbPath({ instance: '7&a&0&0000' });
  const bPath = winUsbPath({ instance: '7&b&0&0000' });
  const a = device({ path: aPath, serialNumber: SERIAL });

  const bSpeedThrow = device({ path: bPath, serialNumber: SERIAL });
  Object.defineProperty(bSpeedThrow, 'speed', {
    enumerable: true,
    get() { throw new Error('speed getter exploded'); },
  });
  for (const order of permutationsOf([a, bSpeedThrow])) {
    const result = bindTrusted(order);
    assert.deepEqual(result.probes, []);
    assert.equal(result.errors.length, 2);
    const aError = result.errors.find((error) => error.code === 'probe/ambiguous');
    assert.equal(aError?.reason, 'multiple-interfaces-for-serial');
    const bError = result.errors.find((error) => error.code === 'probe/invalid');
    assert.equal(bError?.reason, 'candidate-read-failed');
    assert.equal(bError?.details.field, 'speed');
  }

  const bSerialThrow = device({ path: aPath, serialNumber: 'SN-B-UNRELATED' });
  Object.defineProperty(bSerialThrow, 'serialNumber', {
    enumerable: true,
    get() { throw new Error('serial getter exploded'); },
  });
  for (const order of permutationsOf([a, bSerialThrow])) {
    const result = bindTrusted(order);
    assert.deepEqual(result.probes, []);
    assert.equal(result.errors.length, 2);
    const aError = result.errors.find((error) => error.code === 'probe/ambiguous');
    assert.equal(aError?.reason, 'duplicate-winbus-path');
    const bError = result.errors.find((error) => error.code === 'probe/invalid');
    assert.equal(bError?.reason, 'candidate-read-failed');
    assert.equal(bError?.details.field, 'serialNumber');
  }

  const bPathThrow = device({ path: bPath, serialNumber: SERIAL });
  Object.defineProperty(bPathThrow, 'path', {
    enumerable: true,
    get() { throw new Error('path getter exploded'); },
  });
  for (const order of permutationsOf([a, bPathThrow])) {
    const result = bindTrusted(order);
    assert.deepEqual(result.probes, []);
    assert.equal(result.errors.length, 2);
    const aError = result.errors.find((error) => error.code === 'probe/ambiguous');
    assert.equal(['multiple-interfaces-for-serial', 'duplicate-serial-identity'].includes(aError?.reason), true);
    const bError = result.errors.find((error) => error.code === 'probe/invalid');
    assert.equal(bError?.reason, 'candidate-read-failed');
    assert.equal(bError?.details.field, 'path');
  }

  // 两个字段同时抛错时，已读取的字段证据仍保留并参与冲突统计。
  const bBothThrow = device({ path: aPath, serialNumber: SERIAL });
  Object.defineProperty(bBothThrow, 'devicePath', {
    enumerable: true,
    get() { throw new Error('devicePath getter exploded'); },
  });
  Object.defineProperty(bBothThrow, 'speed', {
    enumerable: true,
    get() { throw new Error('speed getter exploded'); },
  });
  const both = bindTrusted([a, bBothThrow]);
  assert.deepEqual(both.probes, []);
  assert.equal(both.errors.length, 2);
  assert.equal(both.errors.some((error) => error.code === 'probe/ambiguous' && error.reason === 'duplicate-winbus-path'), true);
  const bothB = both.errors.find((error) => error.reason === 'candidate-read-failed');
  assert.deepEqual(bothB.details.fields, ['devicePath', 'speed']);
});

test('R-P2-4 isPlainObject 原型校验与 options getter 结构化错误', async () => {
  class OptionsClass {
    constructor() {
      this.vendorId = '1209';
      this.productId = '0001';
    }
  }
  const nonPlainOptions = [
    new Date(),
    new Map(),
    new Set(),
    /x/,
    new OptionsClass(),
    Object.create({ vendorId: '1209', productId: '0001' }),
  ];
  for (const bad of nonPlainOptions) {
    assert.throws(() => createCmsisDapV2ProbeProfile(bad),
      (error) => error.code === 'probe/invalid-profile-config' && error.reason === 'invalid-options',
      Object.prototype.toString.call(bad));
    assert.throws(() => bindCmsisDapV2Candidates(trustedProviderFor([]).listDevices(), bad),
      (error) => error.code === 'probe/invalid' && error.reason === 'invalid-options',
      Object.prototype.toString.call(bad));
    const enumerated = await enumerateCmsisDapV2Probes(bad);
    assert.equal(enumerated.ok, false);
    assert.equal(enumerated.errors[0].reason, 'winusb-enumeration-options-invalid');
    assert.throws(() => createCmsisDapV2Provider(bad),
      (error) => error.code === 'probe/invalid-provider-config' && error.reason === 'invalid-options',
      Object.prototype.toString.call(bad));
  }
  // 原型为 null 的 plain record 仍被接受。
  const nullProtoProviderOptions = Object.assign(Object.create(null), {
    readDevices: () => [device()],
  });
  const nullProtoProvider = createCmsisDapV2Provider(nullProtoProviderOptions);
  assert.equal(nullProtoProvider.listDevices().length, 1);

  const factoryGetter = {};
  Object.defineProperty(factoryGetter, 'vendorId', {
    enumerable: true,
    get() { throw new Error('factory option getter exploded'); },
  });
  assert.throws(() => createCmsisDapV2ProbeProfile(factoryGetter),
    (error) => error.code === 'probe/invalid-profile-config'
      && error.reason === 'options-read-failed' && error.details.field === 'vendorId');

  const bindGetter = {};
  Object.defineProperty(bindGetter, 'profile', {
    enumerable: true,
    get() { throw new Error('bind option getter exploded'); },
  });
  assert.throws(() => bindCmsisDapV2Candidates(trustedProviderFor([]).listDevices(), bindGetter),
    (error) => error.code === 'probe/invalid'
      && error.reason === 'options-read-failed' && error.details.field === 'profile');

  const enumerateGetter = {};
  Object.defineProperty(enumerateGetter, 'provider', {
    enumerable: true,
    get() { throw new Error('enumerate option getter exploded'); },
  });
  const enumeratedGetter = await enumerateCmsisDapV2Probes(enumerateGetter);
  assert.equal(enumeratedGetter.ok, false);
  assert.equal(enumeratedGetter.errors[0].reason, 'winusb-enumeration-options-read-failed');
  assert.equal(enumeratedGetter.errors[0].details.field, 'provider');

  const providerGetter = {};
  Object.defineProperty(providerGetter, 'readDevices', {
    enumerable: true,
    get() { throw new Error('provider option getter exploded'); },
  });
  assert.throws(() => createCmsisDapV2Provider(providerGetter),
    (error) => error.code === 'probe/invalid-provider-config'
      && error.reason === 'options-read-failed' && error.details.field === 'readDevices');

  for (const badFactoryOptions of [
    null,
    'readDevices',
    {},
    { readDevices: 42 },
    { readDevices: () => [], extra: 1 },
  ]) {
    assert.throws(() => createCmsisDapV2Provider(badFactoryOptions),
      (error) => error.code === 'probe/invalid-provider-config',
      JSON.stringify(badFactoryOptions));
  }
});

test('P3-1 手工 profile 断言与工厂契约一致：所有非法覆盖均在绑定/注册/描述符入口拒绝', async () => {
  const withoutIdentitySources = { ...CMSIS_DAP_V2_PROBE_PROFILE };
  delete withoutIdentitySources.identitySources;
  const invalidProfiles = [
    ['negative-speed', { ...CMSIS_DAP_V2_PROBE_PROFILE, requiredUsbFacts: { speed: -1, maxPacketSize: 512 } }],
    ['fractional-speed', { ...CMSIS_DAP_V2_PROBE_PROFILE, requiredUsbFacts: { speed: 1.5, maxPacketSize: 512 } }],
    ['string-speed', { ...CMSIS_DAP_V2_PROBE_PROFILE, requiredUsbFacts: { speed: '3', maxPacketSize: 512 } }],
    ['zero-mps', { ...CMSIS_DAP_V2_PROBE_PROFILE, requiredUsbFacts: { speed: 3, maxPacketSize: 0 } }],
    ['non-array-whitelist', { ...CMSIS_DAP_V2_PROBE_PROFILE, vidPidWhitelist: '1209:0001' }],
    ['empty-whitelist', { ...CMSIS_DAP_V2_PROBE_PROFILE, vidPidWhitelist: [] }],
    ['padded-whitelist', { ...CMSIS_DAP_V2_PROBE_PROFILE, vidPidWhitelist: [{ vendorId: ' 1209 ', productId: '0001' }] }],
    ['mixed-alias-whitelist', { ...CMSIS_DAP_V2_PROBE_PROFILE, vidPidWhitelist: [{ vid: '1209', productId: '0001' }] }],
    ['missing-identity-sources', withoutIdentitySources],
    ['missing-descriptor-source', { ...CMSIS_DAP_V2_PROBE_PROFILE, identitySources: ['winusb-device-path'] }],
    ['duplicate-identity-sources', { ...CMSIS_DAP_V2_PROBE_PROFILE, identitySources: ['usb-device-descriptor', 'usb-device-descriptor'] }],
    ['extra-serial-source', { ...CMSIS_DAP_V2_PROBE_PROFILE, serialSources: ['usb-device-descriptor', 'winusb-device-path'] }],
    ['unfrozen-capabilities', { ...CMSIS_DAP_V2_PROBE_PROFILE, capabilities: { swd: true, jtag: true } }],
    ['custom-capabilities', { ...CMSIS_DAP_V2_PROBE_PROFILE, capabilities: Object.freeze({ swd: true, jtag: false }) }],
    ['partial-capabilities', { ...CMSIS_DAP_V2_PROBE_PROFILE, capabilities: Object.freeze({ swd: true }) }],
    ['unfrozen-protocol-capabilities', { ...CMSIS_DAP_V2_PROBE_PROFILE, protocolCapabilities: { swd: true, jtag: true } }],
    ['custom-protocol-capabilities', { ...CMSIS_DAP_V2_PROBE_PROFILE, protocolCapabilities: Object.freeze({ swd: true, jtag: false }) }],
  ];
  for (const [label, profile] of invalidProfiles) {
    assert.throws(() => bindTrusted([device()], { profile }),
      (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-invalid', label);
    assert.throws(() => new ProbeRegistry([], { profile }),
      (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-invalid', label);
    const enumerated = await enumerateTrusted([device()], { profile });
    assert.equal(enumerated.ok, false, label);
    assert.equal(enumerated.errors[0].code, 'probe/invalid-profile', label);
    assert.equal(enumerated.errors[0].reason, 'cmsis-profile-invalid', label);
    const descriptor = normalizeProbeDescriptor(validDescriptor(), { profile });
    assert.equal(descriptor.ok, false, label);
    assert.equal(descriptor.code, 'probe/invalid-profile', label);
    assert.equal(descriptor.reason, 'cmsis-profile-invalid', label);
  }
  // 工厂生成的 profile 与显式手工 profile 的合法别名 whitelist 均可工作。
  const manualAliasProfile = {
    ...CMSIS_DAP_V2_PROBE_PROFILE,
    vidPidWhitelist: Object.freeze([{ vid: '1209', pid: '0001' }]),
  };
  const manual = bindTrusted([device()], { profile: manualAliasProfile });
  assert.equal(manual.probes.length, 1);
});

test('P3-2 descriptor 直接入口与绑定一致：严格别名/空白/identitySource/片段策略一致', () => {
  const registry = createProbeRegistry([], { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  const validInline = normalizeProbeDescriptor(validDescriptor({
    locator: winUsbPath({ instance: 'SNFRAGMENT1' }),
    serial: 'SNFRAGMENT1',
    probeRef: 'winusb:1209:0001:SNFRAGMENT1',
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(validInline.ok, true, JSON.stringify(validInline));
  assert.equal(validInline.value.identitySource, 'usb-device-descriptor');
  assert.equal(validInline.value.serial, 'SNFRAGMENT1');

  const validContainsFragment = normalizeProbeDescriptor(validDescriptor({
    serial: 'SN-1B84EADD',
    probeRef: 'winusb:1209:0001:SN-1B84EADD',
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(validContainsFragment.ok, true, JSON.stringify(validContainsFragment));

  const aliasOnlyValid = normalizeProbeDescriptor(without(validDescriptor({ serialNumber: SERIAL }), 'serial'), {
    profile: CMSIS_DAP_V2_PROBE_PROFILE,
  });
  assert.equal(aliasOnlyValid.ok, true, JSON.stringify(aliasOnlyValid));
  assert.equal(aliasOnlyValid.value.serial, SERIAL);

  const rejected = [
    ['padded-serialNumber-alias', without(validDescriptor(), 'serial'), { serialNumber: ` ${SERIAL} ` }, 'probe/identity-incomplete', 'probe-identity-incomplete'],
    ['padded-vid', validDescriptor({ vid: ' 1209 ' }), {}, 'probe/identity-incomplete', 'probe-identity-incomplete'],
    ['padded-vendorId-alias', validDescriptor({ vendorId: ' 1209 ' }), {}, 'probe/identity-incomplete', 'probe-identity-incomplete'],
    ['padded-serial-alias-equal', validDescriptor(), { serialNumber: ` ${SERIAL} ` }, 'probe/identity-incomplete', 'probe-identity-incomplete'],
    ['missing-identitySource', without(validDescriptor(), 'identitySource'), {}, 'probe/identity-invalid', 'identity-source-missing'],
    ['path-identitySource', validDescriptor({ identitySource: 'winusb-device-path' }), {}, 'probe/identity-invalid', 'identity-source-invalid'],
    ['empty-identitySource', validDescriptor({ identitySource: '' }), {}, 'probe/identity-invalid', 'identity-source-invalid'],
  ];
  for (const [label, base, extra, code, reason] of rejected) {
    const input = { ...base, ...extra };
    const checked = normalizeProbeDescriptor(input, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
    assert.equal(checked.ok, false, label);
    assert.equal(checked.code, code, label);
    assert.equal(checked.reason, reason, label);
    assert.throws(() => registry.register(input),
      (error) => error.code === code && error.reason === reason, label);
  }

  registry.register(validDescriptor());
  assert.equal(registry.list().length, 1);
});

test('P3-3 WinUSB 路径解析器配置错误结构化：不抛原生 TypeError', () => {
  const path = winUsbPath();
  for (const [options, label] of [
    [{ interfaceGuids: [], interfaceNumbers: ['00'] }, 'empty-guids'],
    [{ interfaceGuids: null, interfaceNumbers: ['00'] }, 'null-guids'],
    [{ interfaceGuids: 'bad', interfaceNumbers: ['00'] }, 'string-guids'],
    [{ interfaceGuids: [GUID], interfaceNumbers: [] }, 'empty-numbers'],
    [{ interfaceGuids: [GUID], interfaceNumbers: null }, 'null-numbers'],
    [{ interfaceGuids: [GUID], interfaceNumbers: 'bad' }, 'string-numbers'],
    [null, 'null-options'],
    [new Date(), 'date-options'],
    [[], 'array-options'],
  ]) {
    let direct;
    assert.doesNotThrow(() => { direct = parseWinUsbInterfacePath(path, options); }, label);
    assert.equal(direct.ok, false, label);
    assert.equal(direct.error.code, 'probe/invalid-path-config', label);
    assert.equal(direct.error.reason, 'winusb-parser-config-invalid', label);
  }
  assert.equal(parseWinUsbInterfacePath(path, undefined).ok, true);
  assert.equal(parseWinUsbInterfacePath(path).ok, true);
  let getterDirect;
  const getterOptions = {};
  Object.defineProperty(getterOptions, 'interfaceGuids', {
    enumerable: true,
    get() { throw new Error('parser option getter exploded'); },
  });
  assert.doesNotThrow(() => { getterDirect = parseWinUsbInterfacePath(path, getterOptions); });
  assert.equal(getterDirect.ok, false);
  assert.equal(getterDirect.error.code, 'probe/invalid-path-config');
  assert.equal(getterDirect.error.reason, 'winusb-parser-config-invalid');

  const wrapperNull = parseWinUsbDevicePath(path, null);
  assert.equal(wrapperNull.ok, false);
  assert.equal(wrapperNull.error.code, 'probe/invalid-path-config');
  assert.equal(wrapperNull.error.reason, 'winusb-parser-config-invalid');
  const wrapperDate = parseWinUsbDevicePath(path, new Date());
  assert.equal(wrapperDate.ok, false);
  assert.equal(wrapperDate.error.code, 'probe/invalid-path-config');
  assert.equal(wrapperDate.error.reason, 'winusb-parser-config-invalid');
  const wrapperGetter = {};
  Object.defineProperty(wrapperGetter, 'profile', {
    enumerable: true,
    get() { throw new Error('profile getter exploded'); },
  });
  const wrapperGetterResult = parseWinUsbDevicePath(path, wrapperGetter);
  assert.equal(wrapperGetterResult.ok, false);
  assert.equal(wrapperGetterResult.error.code, 'probe/invalid-path-config');
  assert.equal(wrapperGetterResult.error.reason, 'winusb-parser-config-invalid');
});

test('P1-1/P2-2 兼容性与描述符：拒绝 legacy 自报 verified、非法/空白/未知状态、非法来源与静态 profile 伪装', () => {
  const baseProbe = {
    probeRef: `winusb:1209:0001:${SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    serial: SERIAL,
  };
  // legacy capabilities + 自报 capabilityVerification=verified 不得升级为设备已验证能力。
  const legacyVerifiedClaim = probeTargetCompatibilityProblem({
    ...baseProbe,
    capabilities: { swd: true, jtag: true },
    capabilityVerification: 'verified',
  }, STM32U5A5_TARGET_PROFILE);
  assert.notEqual(legacyVerifiedClaim, null);
  assert.equal(legacyVerifiedClaim.code, 'device/unsupported');
  assert.equal(legacyVerifiedClaim.reason, 'probe-capability-conflict');
  // legacy capabilities 单独出现只是未验证别名，缺必需已验证能力仍 fail-closed。
  const legacyOnly = probeTargetCompatibilityProblem({
    ...baseProbe,
    capabilities: { swd: true, jtag: true },
  }, STM32U5A5_TARGET_PROFILE);
  assert.equal(legacyOnly.reason, 'probe-capability-missing');
  // 非法/空白/未知 verification 一律 fail-closed。
  for (const [label, verification, expectedReason] of [
    ['number', 123, 'invalid-capability-verification'],
    ['empty', '', 'invalid-capability-verification'],
    ['blank', '   ', 'invalid-capability-verification'],
    ['bogus', 'sometimes', 'invalid-capability-verification'],
    ['unknown-with-boolean', 'unknown', 'probe-capability-conflict'],
  ]) {
    const problem = probeTargetCompatibilityProblem({
      ...baseProbe,
      verifiedCapabilities: { swd: true, jtag: false },
      capabilityVerification: verification,
      capabilitySource: 'measured',
    }, STM32U5A5_TARGET_PROFILE);
    assert.notEqual(problem, null, label);
    assert.equal(problem.code, 'device/unsupported', label);
    assert.equal(problem.reason, expectedReason, label);
  }
  for (const [label, probe, expectedReason] of [
    ['missing-verification', {
      ...baseProbe,
      verifiedCapabilities: { swd: true, jtag: false },
      capabilitySource: 'measured',
    }, 'invalid-capability-verification'],
    ['missing-source', {
      ...baseProbe,
      verifiedCapabilities: { swd: true, jtag: false },
      capabilityVerification: 'verified',
    }, 'probe-capability-conflict'],
    ['invalid-source', {
      ...baseProbe,
      verifiedCapabilities: { swd: true, jtag: false },
      capabilityVerification: 'verified',
      capabilitySource: 'evil',
    }, 'invalid-capability-source'],
    ['source-without-evidence', {
      ...baseProbe,
      capabilitySource: 'measured',
    }, 'capability-source-without-evidence'],
    ['all-unknown-claim-verified', {
      ...baseProbe,
      verifiedCapabilities: { swd: 'unknown', jtag: 'unknown' },
      capabilityVerification: 'verified',
      capabilitySource: 'dap-info',
    }, 'probe-capability-conflict'],
    ['mirror-partial-keys', {
      ...baseProbe,
      capabilities: { swd: true },
      verifiedCapabilities: { swd: true, jtag: false },
      capabilityVerification: 'verified',
      capabilitySource: 'measured',
    }, 'probe-capability-conflict'],
  ]) {
    const problem = probeTargetCompatibilityProblem(probe, STM32U5A5_TARGET_PROFILE);
    assert.notEqual(problem, null, label);
    assert.equal(problem.code, 'device/unsupported', label);
    assert.equal(problem.reason, expectedReason, label);
  }
  // 普通无 probeRef 对象伪装静态 profile（id + protocolCapabilities + 自报 capabilities）不得绕过。
  const staticShape = probeTargetCompatibilityProblem({
    id: CMSIS_DAP_V2_PROBE_PROFILE.id,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    serial: SERIAL,
    protocolCapabilities: { swd: true, jtag: true },
    capabilities: { swd: true, jtag: true },
  }, STM32U5A5_TARGET_PROFILE);
  assert.equal(staticShape.code, 'device/unsupported');
  assert.equal(staticShape.reason, 'probe-capability-missing');
  // 合法实测/已验证 SWD-only 证据仍兼容（正例）。
  assert.equal(probeTargetCompatibilityProblem({
    ...baseProbe,
    verifiedCapabilities: { swd: true, jtag: false },
    capabilityVerification: 'verified',
    capabilitySource: 'measured',
  }, STM32U5A5_TARGET_PROFILE), null);

  // 描述符入口同域一致：verified 布尔必须有显式 verification 与合法 source；source 不可无证据。
  const invalidDescriptors = [
    ['verified-without-source', validDescriptor({
      verifiedCapabilities: { swd: true, jtag: true },
      capabilityVerification: 'verified',
    }), 'probe/capability-conflict', 'probe-capability-conflict'],
    ['verified-without-verification', validDescriptor({
      verifiedCapabilities: { swd: true, jtag: true },
      capabilitySource: 'measured',
    }), 'probe/capability-evidence-invalid', 'invalid-capability-verification'],
    ['invalid-source', validDescriptor({
      verifiedCapabilities: { swd: true, jtag: true },
      capabilityVerification: 'verified',
      capabilitySource: 'evil',
    }), 'probe/capability-evidence-invalid', 'invalid-capability-source'],
    ['source-only', validDescriptor({ capabilitySource: 'measured' }),
      'probe/capability-evidence-invalid', 'capability-source-without-evidence'],
    ['unknown-values-with-source', validDescriptor({
      verifiedCapabilities: { swd: 'unknown', jtag: 'unknown' },
      capabilityVerification: 'unverified',
      capabilitySource: 'dap-info',
    }), 'probe/capability-evidence-invalid', 'capability-source-without-evidence'],
    ['blank-verification', validDescriptor({
      verifiedCapabilities: { swd: true, jtag: true },
      capabilityVerification: '   ',
      capabilitySource: 'measured',
    }), 'probe/capability-evidence-invalid', 'invalid-capability-verification'],
    ['number-verification', validDescriptor({
      verifiedCapabilities: { swd: true, jtag: true },
      capabilityVerification: 42,
      capabilitySource: 'measured',
    }), 'probe/capability-evidence-invalid', 'invalid-capability-verification'],
    ['mirror-partial-keys', validDescriptor({
      capabilities: { swd: true },
      verifiedCapabilities: { swd: true, jtag: false },
      capabilityVerification: 'verified',
      capabilitySource: 'measured',
    }), 'probe/capability-conflict', 'probe-capability-conflict'],
    ['all-unknown-claim-verified', validDescriptor({
      verifiedCapabilities: { swd: 'unknown', jtag: 'unknown' },
      capabilityVerification: 'verified',
    }), 'probe/capability-conflict', 'probe-capability-conflict'],
  ];
  const registry = createProbeRegistry([], { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  for (const [label, input, code, reason] of invalidDescriptors) {
    const checked = normalizeProbeDescriptor(input, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
    assert.equal(checked.ok, false, label);
    assert.equal(checked.code, code, label);
    assert.equal(checked.reason, reason, label);
    assert.throws(() => registry.register(input),
      (error) => error.code === code && error.reason === reason, label);
  }
  const explicitUnknown = normalizeProbeDescriptor(validDescriptor({
    verifiedCapabilities: { swd: 'unknown', jtag: 'unknown' },
    capabilityVerification: 'unknown',
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(explicitUnknown.ok, true, JSON.stringify(explicitUnknown));
  assert.equal(explicitUnknown.value.capabilityVerification, 'unknown');
  assert.equal(explicitUnknown.value.capabilitySource, null);
});

test('P2-1/P2-5/P3-2 候选证据：来源判定、JTAG-only、无能力与错误优先级回归', () => {
  // 只有实测证据却声明 capabilitySource=dap-info：必须拒绝，不得误标为 dap-info。
  const mislabel = bindTrusted([device({
    verifiedCapabilities: { swd: true, jtag: false },
    capabilityVerification: 'verified',
    capabilitySource: 'dap-info',
  })]);
  assert.deepEqual(mislabel.probes, []);
  assert.equal(mislabel.errors[0].code, 'probe/capability-conflict');
  assert.equal(mislabel.errors[0].reason, 'probe-capability-conflict');
  assert.deepEqual(mislabel.errors[0].details.fields, ['capabilitySource', 'dapInfo']);

  // dapInfo 与 capabilitySource=measured 冲突。
  const dapSourceConflict = bindTrusted([device({ dapInfo: { caps: 0x03 }, capabilitySource: 'measured' })]);
  assert.deepEqual(dapSourceConflict.probes, []);
  assert.equal(dapSourceConflict.errors[0].code, 'probe/capability-conflict');
  assert.equal(dapSourceConflict.errors[0].reason, 'probe-capability-conflict');

  // 来源/状态非法与无证据来源。
  for (const [label, overrides, code, reason] of [
    ['source-without-evidence', { capabilitySource: 'measured' },
      'probe/capability-evidence-invalid', 'capability-source-without-evidence'],
    ['unknown-measured-source', {
      verifiedCapabilities: { swd: 'unknown', jtag: 'unknown' },
      capabilityVerification: 'unverified',
      capabilitySource: 'measured',
    }, 'probe/capability-evidence-invalid', 'capability-source-without-evidence'],
    ['invalid-source', { capabilitySource: 'evil' },
      'probe/capability-evidence-invalid', 'invalid-capability-source'],
    ['invalid-verification-number', {
      verifiedCapabilities: { swd: true, jtag: false },
      capabilityVerification: 123,
    }, 'probe/capability-evidence-invalid', 'invalid-capability-verification'],
    ['invalid-verification-blank', {
      verifiedCapabilities: { swd: true, jtag: false },
      capabilityVerification: '   ',
    }, 'probe/capability-evidence-invalid', 'invalid-capability-verification'],
    ['invalid-verification-null', {
      verifiedCapabilities: { swd: true, jtag: false },
      capabilityVerification: null,
    }, 'probe/capability-evidence-invalid', 'invalid-capability-verification'],
    ['claimed-verified-without-evidence', { capabilityVerification: 'verified' },
      'probe/capability-conflict', 'probe-capability-conflict'],
  ]) {
    const result = bindTrusted([device(overrides)]);
    assert.deepEqual(result.probes, [], label);
    assert.equal(result.errors[0].code, code, label);
    assert.equal(result.errors[0].reason, reason, label);
  }

  // 实测证据未声明来源时标注 measured；显式 unknown 无证据时保留 unknown。
  const measuredDefault = bindTrusted([device({
    verifiedCapabilities: { swd: true, jtag: false },
    capabilityVerification: 'verified',
  })]);
  assert.equal(measuredDefault.probes.length, 1, JSON.stringify(measuredDefault.errors));
  assert.equal(measuredDefault.probes[0].capabilitySource, 'measured');
  const unknownExplicit = bindTrusted([device({ capabilityVerification: 'unknown' })]);
  assert.equal(unknownExplicit.probes.length, 1, JSON.stringify(unknownExplicit.errors));
  assert.equal(unknownExplicit.probes[0].capabilityVerification, 'unknown');
  assert.equal(unknownExplicit.probes[0].capabilitySource, null);

  // JTAG-only（caps=0x02）不得误判为 SWD；无能力（caps=0/空列表/零字节）不继承 profile。
  const jtagOnly = bindTrusted([device({ dapInfo: { caps: 0x02 } })]);
  assert.equal(jtagOnly.probes.length, 1, JSON.stringify(jtagOnly.errors));
  assert.deepEqual(jtagOnly.probes[0].verifiedCapabilities, { swd: false, jtag: true });
  assert.equal(jtagOnly.probes[0].capabilityVerification, 'verified');
  assert.equal(jtagOnly.probes[0].capabilitySource, 'dap-info');
  const jtagOnlyForU5 = probeTargetCompatibilityProblem(jtagOnly.probes[0], STM32U5A5_TARGET_PROFILE);
  assert.equal(jtagOnlyForU5.reason, 'probe-capability-missing');
  assert.equal(jtagOnlyForU5.details.requiredCapability, 'swd');
  const jtagRequiredTarget = {
    ...STM32U5A5_TARGET_PROFILE,
    debugBackend: {
      ...STM32U5A5_TARGET_PROFILE.debugBackend,
      requiredProbeCapabilities: Object.freeze({ jtag: true }),
    },
  };
  assert.equal(probeTargetCompatibilityProblem(jtagOnly.probes[0], jtagRequiredTarget), null);
  for (const caps of [0, '0', '00', []]) {
    const noCap = bindTrusted([device({ dapInfo: { caps } })]);
    assert.equal(noCap.probes.length, 1, `caps=${JSON.stringify(caps)} ${JSON.stringify(noCap.errors)}`);
    assert.deepEqual(noCap.probes[0].verifiedCapabilities, { swd: false, jtag: false }, `caps=${JSON.stringify(caps)}`);
    assert.equal(noCap.probes[0].capabilityVerification, 'verified');
    assert.equal(noCap.probes[0].capabilitySource, 'dap-info');
    const noCapProblem = probeTargetCompatibilityProblem(noCap.probes[0], STM32U5A5_TARGET_PROFILE);
    assert.equal(noCapProblem.reason, 'probe-capability-missing', `caps=${JSON.stringify(caps)}`);
  }

  // 重复能力名按冲突拒绝。
  const duplicateNames = bindTrusted([device({ dapInfo: { caps: ['swd', 'swd'] } })]);
  assert.deepEqual(duplicateNames.probes, []);
  assert.equal(duplicateNames.errors[0].code, 'probe/capability-conflict');
  assert.equal(duplicateNames.errors[0].reason, 'probe-capability-conflict');

  // 错误优先级：注入/未知字段错误优先于能力证据错误。
  const injectedAndCapability = bindTrusted([device({
    dapInfo: { caps: 0x05 },
    capabilities: { swd: true, jtag: true },
  })]);
  assert.deepEqual(injectedAndCapability.probes, []);
  assert.equal(injectedAndCapability.errors[0].code, 'probe/capability-injected');
  assert.equal(injectedAndCapability.errors[0].reason, 'injected-probe-capability');
  const unknownAndCapability = bindTrusted([device({
    dapInfo: { caps: 0x05 },
    capabilityFlags: { swd: true },
  })]);
  assert.deepEqual(unknownAndCapability.probes, []);
  assert.equal(unknownAndCapability.errors[0].code, 'probe/invalid');
  assert.equal(unknownAndCapability.errors[0].reason, 'invalid-candidate-field');
  assert.equal(unknownAndCapability.errors[0].details.field, 'capabilityFlags');
});

test('P3-1 直接描述符/兼容性入口对抛错 getter 返回结构化错误而不抛原生异常', () => {
  const descriptor = validDescriptor();
  Object.defineProperty(descriptor, 'capabilityVerification', {
    enumerable: true,
    get() { throw new Error('descriptor getter exploded'); },
  });
  let checked;
  assert.doesNotThrow(() => {
    checked = normalizeProbeDescriptor(descriptor, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  });
  assert.equal(checked.ok, false);
  assert.equal(checked.code, 'probe/invalid');
  assert.equal(checked.reason, 'candidate-read-failed');

  const probe = {
    probeRef: `winusb:1209:0001:${SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    serial: SERIAL,
  };
  Object.defineProperty(probe, 'verifiedCapabilities', {
    enumerable: true,
    get() { throw new Error('probe getter exploded'); },
  });
  let problem;
  assert.doesNotThrow(() => {
    problem = probeTargetCompatibilityProblem(probe, STM32U5A5_TARGET_PROFILE);
  });
  assert.notEqual(problem, null);
  assert.equal(problem.code, 'device/unsupported');
  assert.equal(problem.reason, 'probe-invalid');
});

test('枚举入口副作用证明：传递依赖图无真实枚举/适配器，provider 是唯一可观测注入点', async () => {
  const MODULE_IMPORT_PATTERN = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const graph = new Map();
  const pending = [MODULE_PATH];
  while (pending.length > 0) {
    const file = pending.pop();
    if (graph.has(file)) continue;
    const source = readFileSync(file, 'utf8');
    graph.set(file, source);
    for (const match of source.matchAll(MODULE_IMPORT_PATTERN)) {
      const specifier = match[1];
      assert.equal(specifier.startsWith('.'), true, `${file} imports non-local module ${specifier}`);
      pending.push(resolve(dirname(file), specifier));
    }
  }
  assert.deepEqual([...graph.keys()].map((file) => file.split(/[\\/]/).pop()).sort(), [
    'operation-result.js',
    'probe-cmsis-dap-v2.js',
    'probe-registry.js',
    'project-scope.js',
    'winusb-device-path.js',
  ]);
  for (const [file, source] of graph) {
    const forbidden = /(?:^|\n)\s*(?:import|export)[^\n]*['"](?:node:)?(?:child_process|serialport|koffi|net|http|https)['"]|\brequire\s*\(|\bimport\s*\(|\bnavigator\.usb\b|\bSetupDi|\bWinUsb_|\bCreateFile|\bexecFile|\bspawn\s*\(/;
    assert.equal(forbidden.test(source), false, `${file} contains forbidden real device/process entrypoint`);
  }

  const runtime = await import('../host/probe-cmsis-dap-v2.js');
  assert.deepEqual(Object.keys(runtime).sort(), [
    'CMSIS_DAP_V2_PROBE_PROFILE',
    'bindCmsisDapV2Candidates',
    'cmsisDapV2ProbeRefOf',
    'createCmsisDapV2Provider',
    'enumerateCmsisDapV2Probes',
    'parseWinUsbDevicePath',
  ]);

  const childProcessCalls = [];
  const methods = ['exec', 'execFile', 'execFileSync', 'execSync', 'spawn', 'spawnSync', 'fork'];
  const originals = new Map();
  for (const method of methods) {
    originals.set(method, childProcess[method]);
    childProcess[method] = (...args) => {
      childProcessCalls.push({ method, args });
      throw new Error(`child_process.${method} must not be called`);
    };
  }
  let providerCalls = 0;
  try {
    const conflict = await enumerateCmsisDapV2Probes({
      provider: createCmsisDapV2Provider({
        readDevices: async () => {
          providerCalls += 1;
          return [
            device({ path: winUsbPath({ instance: '7&1&0&0000' }), serialNumber: 'SN-C' }),
            device({ path: winUsbPath({ instance: '7&2&0&0000' }), serialNumber: 'SN-C' }),
            device({ path: winUsbPath({ instance: '7&3&0&0000' }), serialNumber: 'SN-D' }),
            device({ path: winUsbPath({ instance: '7&3&0&0000' }), serialNumber: 'SN-E' }),
          ];
        },
      }),
    });
    assert.equal(providerCalls, 1);
    assert.equal(conflict.ok, true);
    assert.deepEqual(conflict.probes, []);
    assert.equal(conflict.errors.length, 4);
    for (const error of conflict.errors) {
      assert.equal(error.code, 'probe/ambiguous');
      assert.equal('adapter' in error, false);
    }
  } finally {
    for (const method of methods) childProcess[method] = originals.get(method);
  }
  assert.deepEqual(childProcessCalls, []);
});
