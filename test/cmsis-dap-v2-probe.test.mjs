import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CMSIS_DAP_V2_PROBE_PROFILE,
  CMSIS_DAP_V2_SERIAL_PATTERN,
  ESP32S3_PROBE_PROFILE,
  ProbeRegistry,
  createCmsisDapV2ProbeProfile,
  createProbeRegistry,
  normalizeProbeDescriptor,
} from '../host/probe-registry.js';
import {
  bindCmsisDapV2Candidates,
  cmsisDapV2ProbeRefOf,
  enumerateCmsisDapV2Probes,
  parseWinUsbDevicePath,
} from '../host/probe-cmsis-dap-v2.js';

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
    const bound = bindCmsisDapV2Candidates([device({ path })]);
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
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.capabilities, { swd: true, jtag: true });
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.interfaceNumbers, ['00']);
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.interfaceGuids, [GUID]);
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.requiredUsbFacts, { speed: 3, maxPacketSize: 512 });
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.serialSources, ['usb-device-descriptor']);
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.requireStableSerial, true);
  assert.equal(CMSIS_DAP_V2_SERIAL_PATTERN.test(SERIAL), true);
  assert.equal(CMSIS_DAP_V2_SERIAL_PATTERN.test('SN CMSIS'), false);

  const providerCalls = [];
  const result = await enumerateCmsisDapV2Probes({
    listDevices: async () => {
      providerCalls.push('list');
      return [device({ speed: 3, maxPacketSize: 512 })];
    },
  });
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
  assert.deepEqual(probe.capabilities, CMSIS_DAP_V2_PROBE_PROFILE.capabilities);
  assert.equal(Object.isFrozen(probe), true);
  assert.equal(Object.isFrozen(probe.capabilities), true);

  const descriptor = normalizeProbeDescriptor(validDescriptor(), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(descriptor.ok, true, JSON.stringify(descriptor));
  assert.equal(descriptor.value.physicalId, `usb:1209:0001:${SERIAL}`);
  assert.equal(descriptor.value.locator, winUsbPath());
  assert.equal(descriptor.value.interfaceNumber, '00');
  assert.deepEqual(descriptor.value.capabilities, CMSIS_DAP_V2_PROBE_PROFILE.capabilities);

  const registry = createProbeRegistry([], { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  registry.register(descriptor.value);
  assert.equal(registry.list().length, 1);
  assert.equal(normalizeProbeDescriptor(probe, { profile: CMSIS_DAP_V2_PROBE_PROFILE }).ok, true);
  assert.throws(() => registry.register(descriptor.value),
    (error) => error.code === 'probe/duplicate' && error.reason === 'duplicate-probe');
  assert.throws(() => registry.register(validDescriptor({ probeRef: 'winusb:1209:0001:other-ref' })),
    (error) => error.code === 'probe/identity-invalid' && error.reason === 'probe-ref-mismatch');
});

test('配置化 VID/PID 白名单：单对/多对筛选生效，且白名单不降低序列号唯一性', () => {
  const customProfile = createCmsisDapV2ProbeProfile({ vendorId: 'c251', productId: 'f00a' });
  assert.deepEqual(customProfile.vidPidWhitelist, [{ vendorId: 'C251', productId: 'F00A' }]);
  const customPath = winUsbPath({ vid: 'c251', pid: 'f00a' });
  const customBound = bindCmsisDapV2Candidates([device({ path: customPath })], { profile: customProfile });
  assert.equal(customBound.ok, true);
  assert.equal(customBound.probes.length, 1);
  assert.equal(customBound.probes[0].vid, 'C251');
  assert.equal(customBound.probes[0].pid, 'F00A');
  assert.equal(customBound.probes[0].probeRef, `winusb:C251:F00A:${SERIAL}`);
  assert.equal(customBound.probes[0].physicalId, `usb:C251:F00A:${SERIAL}`);

  const filteredStandard = bindCmsisDapV2Candidates([device()], { profile: customProfile });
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
  const multi = bindCmsisDapV2Candidates([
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

  const duplicateSerialAcrossWhitelist = bindCmsisDapV2Candidates([
    device({ path: winUsbPath(), serialNumber: SERIAL }),
    device({ path: customPath, serialNumber: SERIAL }),
  ], { profile: multiProfile });
  assert.deepEqual(duplicateSerialAcrossWhitelist.probes, []);
  assert.equal(duplicateSerialAcrossWhitelist.errors.length, 2);
  for (const error of duplicateSerialAcrossWhitelist.errors) {
    assert.equal(error.code, 'probe/ambiguous');
    assert.equal(error.reason, 'duplicate-serial-identity');
  }

  const filteredConflict = bindCmsisDapV2Candidates([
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
    ['dapInfo', device({ path: bPath, serialNumber: SERIAL, dapInfo: { caps: 'x' } }), 'probe/capability-injected', 'injected-probe-capability'],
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
    const result = bindCmsisDapV2Candidates([a, b]);
    assert.deepEqual(result.probes, [], label);
    assert.equal(result.errors.length, 2, label);
    assert.equal(result.unrecognized, 2, label);
    const aError = result.errors.find((error) => error.probeRef === `winusb:1209:0001:${SERIAL}`);
    assert.equal(aError?.code, 'probe/ambiguous', label);
    assert.equal(['multiple-interfaces-for-serial', 'duplicate-serial-identity'].includes(aError?.reason), true, label);
    const bError = result.errors.find((error) => error.probeRef === null || error.reason === bReason);
    assert.equal(bError?.reason, bReason, label);
    assert.equal(bError?.code, bCode, label);
    const reversed = bindCmsisDapV2Candidates([b, a]);
    assert.deepEqual(reversed.probes, [], `${label}:reversed`);
    assert.equal(reversed.errors.length, 2, `${label}:reversed`);
  }

  const lowercasePeer = bindCmsisDapV2Candidates([
    a,
    device({ path: bPath, serialNumber: SERIAL.toLowerCase() }),
  ]);
  assert.deepEqual(lowercasePeer.probes, []);
  assert.equal(lowercasePeer.errors.length, 2);
  for (const error of lowercasePeer.errors) {
    assert.equal(error.code, 'probe/ambiguous');
    assert.equal(error.reason, 'multiple-interfaces-for-serial');
  }

  const pathWithoutSerial = bindCmsisDapV2Candidates([
    a,
    without(device({ path: aPath }), 'serialNumber'),
  ]);
  assert.deepEqual(pathWithoutSerial.probes, []);
  assert.equal(pathWithoutSerial.errors.length, 2);
  assert.equal(pathWithoutSerial.errors.some((error) => error.reason === 'duplicate-winbus-path'), true);
  assert.equal(pathWithoutSerial.errors.some((error) => error.reason === 'serial-missing'), true);

  const customProfile = createCmsisDapV2ProbeProfile({ vidPidWhitelist: ['1209:0001', 'c251:f00a'] });
  const filteredPeer = bindCmsisDapV2Candidates([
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
  const conflictResult = bindCmsisDapV2Candidates([a, conflictB]);
  assert.deepEqual(conflictResult.probes, []);
  assert.equal(conflictResult.errors.length, 2);
  const aConflict = conflictResult.errors.find((error) => error.reason === 'duplicate-winbus-path');
  const bConflict = conflictResult.errors.find((error) => error.reason === 'winusb-path-conflict');
  assert.equal(aConflict?.code, 'probe/ambiguous');
  assert.equal(bConflict?.code, 'probe/invalid-path');

  const invalidB = device({ path: p1, devicePath: 42, serialNumber: 'SN-B' });
  const invalidResult = bindCmsisDapV2Candidates([a, invalidB]);
  assert.deepEqual(invalidResult.probes, []);
  assert.equal(invalidResult.errors.length, 2);
  assert.equal(invalidResult.errors.some((error) => error.reason === 'duplicate-winbus-path'), true);
  assert.equal(invalidResult.errors.some((error) => error.reason === 'winusb-path-invalid'), true);

  const locatorConflictB = device({ path: p1, locator: p2, serialNumber: 'SN-B' });
  const locatorResult = bindCmsisDapV2Candidates([a, locatorConflictB]);
  assert.deepEqual(locatorResult.probes, []);
  assert.equal(locatorResult.errors.some((error) => error.reason === 'duplicate-winbus-path'), true);
  assert.equal(locatorResult.errors.some((error) => error.reason === 'winusb-path-conflict'), true);

  const c = device({ path: p2, serialNumber: 'SN-C' });
  const triple = bindCmsisDapV2Candidates([a, conflictB, c]);
  assert.deepEqual(triple.probes, []);
  assert.equal(triple.errors.length, 3);
  assert.equal(triple.errors.filter((error) => error.reason === 'duplicate-winbus-path').length, 2);
  assert.equal(triple.errors.filter((error) => error.reason === 'winusb-path-conflict').length, 1);

  const onlyP2InvalidAlias = device({ path: p2, devicePath: 42, serialNumber: 'SN-D' });
  const independent = bindCmsisDapV2Candidates([a, onlyP2InvalidAlias]);
  assert.deepEqual(independent.probes.map((probe) => probe.probeRef), ['winusb:1209:0001:SN-A']);
  assert.equal(independent.errors.length, 1);
  assert.equal(independent.errors[0].reason, 'winusb-path-invalid');
});

test('缺序列号/非法序列号/序列号来源与稳定性证据拒绝：仅路径实例段不能冒充序列号', async () => {
  const missingSerial = bindCmsisDapV2Candidates([without(device(), 'serialNumber')]);
  assert.deepEqual(missingSerial.probes, []);
  assert.equal(missingSerial.errors.length, 1);
  assert.equal(missingSerial.errors[0].code, 'probe/identity-incomplete');
  assert.equal(missingSerial.errors[0].reason, 'serial-missing');

  const instanceLikeSerial = bindCmsisDapV2Candidates([without(device({ path: winUsbPath({ instance: SERIAL }) }), 'serialNumber')]);
  assert.deepEqual(instanceLikeSerial.probes, []);
  assert.equal(instanceLikeSerial.errors[0].reason, 'serial-missing');

  for (const serialNumber of ['', '   ', null, undefined]) {
    const result = bindCmsisDapV2Candidates([device({ serialNumber })]);
    assert.deepEqual(result.probes, [], String(serialNumber));
    assert.equal(result.errors[0].reason, 'serial-missing', String(serialNumber));
  }
  for (const serialNumber of [' SN-TRIM', 'SN-TRIM ', 'SN WITH SPACE', 'SN/SLASH', 'SN#HASH', 'A'.repeat(129), 'SN\u0000X']) {
    const result = bindCmsisDapV2Candidates([device({ serialNumber })]);
    assert.deepEqual(result.probes, [], JSON.stringify(serialNumber));
    assert.equal(result.errors[0].code, 'probe/identity-incomplete', JSON.stringify(serialNumber));
    assert.equal(result.errors[0].reason, 'serial-invalid', JSON.stringify(serialNumber));
  }
  const conflict = bindCmsisDapV2Candidates([device({ serial: SERIAL, serialNumber: OTHER_SERIAL })]);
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
    const result = bindCmsisDapV2Candidates([candidate]);
    assert.deepEqual(result.probes, [], reason);
    assert.equal(result.errors[0].code, 'probe/identity-source-invalid', reason);
    assert.equal(result.errors[0].reason, reason);
  }
  const fragment = bindCmsisDapV2Candidates([
    device({ path: winUsbPath({ instance: 'SNFRAGMENT1' }), serialNumber: 'SNFRAGMENT1' }),
  ]);
  assert.deepEqual(fragment.probes, []);
  assert.equal(fragment.errors[0].reason, 'serial-instance-fragment');
  const fragmentSubstring = bindCmsisDapV2Candidates([device({ serialNumber: '1B84EADD' })]);
  assert.deepEqual(fragmentSubstring.probes, []);
  assert.equal(fragmentSubstring.errors[0].reason, 'serial-instance-fragment');

  const paddedDescriptor = normalizeProbeDescriptor(validDescriptor({ serial: ` ${SERIAL} ` }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(paddedDescriptor.ok, false);
  assert.equal(paddedDescriptor.reason, 'probe-identity-incomplete');

  const enumerated = await enumerateCmsisDapV2Probes({ listDevices: async () => [without(device(), 'serialNumber')] });
  assert.equal(enumerated.ok, true);
  assert.deepEqual(enumerated.probes, []);
  assert.equal(enumerated.errors[0].reason, 'serial-missing');
});

test('硬件事实契约：speed/maxPacketSize 缺失或不匹配 fail closed，显式配置 profile 才可覆盖', () => {
  const missingSpeed = bindCmsisDapV2Candidates([without(device(), 'speed')]);
  assert.deepEqual(missingSpeed.probes, []);
  assert.equal(missingSpeed.errors[0].code, 'probe/hardware-facts-mismatch');
  assert.equal(missingSpeed.errors[0].reason, 'usb-facts-missing');

  const missingMps = bindCmsisDapV2Candidates([without(device(), 'maxPacketSize')]);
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
    const result = bindCmsisDapV2Candidates([candidate]);
    assert.deepEqual(result.probes, [], reason);
    assert.equal(result.errors[0].code, 'probe/hardware-facts-mismatch', reason);
    assert.equal(result.errors[0].reason, reason);
  }

  const fullSpeedProfile = createCmsisDapV2ProbeProfile({
    vendorId: '1209',
    productId: '0001',
    requiredUsbFacts: { speed: 2, maxPacketSize: 64 },
  });
  assert.equal(bindCmsisDapV2Candidates([device()], { profile: fullSpeedProfile }).probes.length, 0);
  assert.equal(bindCmsisDapV2Candidates([device({ speed: 2, maxPacketSize: 64 })], { profile: fullSpeedProfile }).probes.length, 1);
});

test('能力字段注入校验：全部能力字段检查，仅唯一且与 profile 完全一致的 capabilities 透传', () => {
  for (const injected of [
    { capabilities: { swd: false, jtag: false } },
    { capabilities: { swd: true, jtag: true } },
    { caps: '0100' },
    { dapInfo: { protocol: '2.1.1', caps: '0100' } },
    { protocolVersion: '2.1.1' },
    { features: ['swd'] },
    { capabilities: { swd: true, jtag: true }, caps: 'evil' },
    { capabilities: { swd: true, jtag: true }, dapInfo: { x: 1 }, protocolVersion: '2.1.1' },
  ]) {
    const result = bindCmsisDapV2Candidates([device(injected)]);
    assert.deepEqual(result.probes, [], JSON.stringify(injected));
    assert.equal(result.errors.length, 1, JSON.stringify(injected));
    assert.equal(result.errors[0].code, 'probe/capability-injected', JSON.stringify(injected));
    assert.equal(result.errors[0].reason, 'injected-probe-capability', JSON.stringify(injected));
  }
  const multiField = bindCmsisDapV2Candidates([
    device({ capabilities: { swd: true, jtag: true }, caps: 'evil', dapInfo: { x: 1 } }),
  ]);
  assert.deepEqual(multiField.errors[0].details.fields, ['capabilities', 'caps', 'dapInfo']);
  const unknownCandidateField = bindCmsisDapV2Candidates([device({ capabilityFlags: { swd: true } })]);
  assert.deepEqual(unknownCandidateField.probes, []);
  assert.equal(unknownCandidateField.errors[0].code, 'probe/invalid');
  assert.equal(unknownCandidateField.errors[0].reason, 'invalid-candidate-field');
  assert.equal(unknownCandidateField.errors[0].details.field, 'capabilityFlags');

  const exactCapabilities = normalizeProbeDescriptor(validDescriptor({
    capabilities: { swd: true, jtag: true },
  }), { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(exactCapabilities.ok, true, JSON.stringify(exactCapabilities));

  for (const extra of [
    { capabilities: { swd: true, jtag: true }, caps: 'evil' },
    { capabilities: { swd: true, jtag: true }, dapInfo: { x: 1 } },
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
  assert.throws(() => bindCmsisDapV2Candidates([device()], { profile: ESP32S3_PROBE_PROFILE }),
    (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-required');
  assert.throws(() => bindCmsisDapV2Candidates([device()], {
    profile: { ...CMSIS_DAP_V2_PROBE_PROFILE, rejectInjectedCapabilities: false },
  }), (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-unsafe');
  for (const broken of [
    { ...CMSIS_DAP_V2_PROBE_PROFILE, interfaceNumbers: [] },
    { ...CMSIS_DAP_V2_PROBE_PROFILE, interfaceGuids: [] },
    { ...CMSIS_DAP_V2_PROBE_PROFILE, requiredUsbFacts: { speed: 3 } },
    { ...CMSIS_DAP_V2_PROBE_PROFILE, requireStableSerial: false },
    { ...CMSIS_DAP_V2_PROBE_PROFILE, serialSources: [] },
  ]) {
    assert.throws(() => bindCmsisDapV2Candidates([device()], { profile: broken }),
      (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-invalid');
  }
  assert.throws(() => new ProbeRegistry([], {
    profile: { ...CMSIS_DAP_V2_PROBE_PROFILE, rejectInjectedCapabilities: false },
  }), (error) => error.code === 'probe/invalid-profile' && error.reason === 'cmsis-profile-unsafe');

  const tampered = { ...CMSIS_DAP_V2_PROBE_PROFILE, rejectInjectedCapabilities: false };
  const enumeratedTampered = await enumerateCmsisDapV2Probes({
    listDevices: async () => [device({ caps: 'evil' })],
    profile: tampered,
  });
  assert.equal(enumeratedTampered.ok, false);
  assert.equal(enumeratedTampered.failed, true);
  assert.deepEqual(enumeratedTampered.probes, []);
  assert.equal(enumeratedTampered.errors[0].code, 'probe/invalid-profile');
  assert.equal(enumeratedTampered.errors[0].reason, 'cmsis-profile-unsafe');

  const enumeratedEsp = await enumerateCmsisDapV2Probes({
    listDevices: async () => [device()],
    profile: ESP32S3_PROBE_PROFILE,
  });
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

test('provider 枚举边界：对象/别名/冲突/稀疏数组/getter 异常均结构化处理', async () => {
  const noProvider = await enumerateCmsisDapV2Probes();
  assert.equal(noProvider.ok, false);
  assert.equal(noProvider.failed, true);
  assert.deepEqual(noProvider.probes, []);
  assert.equal(noProvider.errors[0].code, 'probe/enumeration-unavailable');
  assert.equal(noProvider.errors[0].reason, 'winusb-enumeration-provider-missing');

  const providerObject = await enumerateCmsisDapV2Probes({
    provider: { listDevices: async () => [device()] },
  });
  assert.equal(providerObject.ok, true);
  assert.equal(providerObject.probes.length, 1);
  assert.equal(providerObject.probes[0].probeRef, `winusb:1209:0001:${SERIAL}`);

  const providerFunction = await enumerateCmsisDapV2Probes({ provider: async () => [device()] });
  assert.equal(providerFunction.ok, true);
  assert.equal(providerFunction.probes.length, 1);

  const bothProviders = await enumerateCmsisDapV2Probes({
    listDevices: async () => [device()],
    provider: async () => [device()],
  });
  assert.equal(bothProviders.ok, false);
  assert.equal(bothProviders.errors[0].reason, 'winusb-enumeration-provider-conflict');

  for (const options of [
    { listDevices: 42 },
    { provider: 42 },
    { provider: {} },
    { provider: { listDevices: 42 } },
  ]) {
    const result = await enumerateCmsisDapV2Probes(options);
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(result.errors[0].reason, 'winusb-enumeration-provider-invalid', JSON.stringify(options));
  }

  const nullOptions = await enumerateCmsisDapV2Probes(null);
  assert.equal(nullOptions.ok, false);
  assert.equal(nullOptions.errors[0].reason, 'winusb-enumeration-options-invalid');
  assert.throws(() => bindCmsisDapV2Candidates([], null),
    (error) => error.code === 'probe/invalid' && error.reason === 'invalid-options');

  const providerFailure = await enumerateCmsisDapV2Probes({
    listDevices: async () => { throw new Error('provider offline'); },
  });
  assert.equal(providerFailure.ok, false);
  assert.equal(providerFailure.failed, true);
  assert.equal(providerFailure.errors[0].reason, 'winusb-enumeration-failed');
  assert.equal(providerFailure.errors[0].message.includes('provider offline'), true);

  for (const value of [{ devices: [] }, null, 'devices', 42]) {
    const invalidResponse = await enumerateCmsisDapV2Probes({ listDevices: async () => value });
    assert.equal(invalidResponse.ok, false, JSON.stringify(value));
    assert.equal(invalidResponse.errors[0].reason, 'winusb-enumeration-invalid-response', JSON.stringify(value));
  }

  const sparse = new Array(2);
  sparse[0] = device();
  assert.throws(() => bindCmsisDapV2Candidates(sparse),
    (error) => error.code === 'probe/invalid' && error.reason === 'candidates-sparse');
  const sparseResult = await enumerateCmsisDapV2Probes({ listDevices: async () => sparse });
  assert.equal(sparseResult.ok, false);
  assert.equal(sparseResult.failed, true);
  assert.equal(sparseResult.errors[0].reason, 'candidates-sparse');

  const throwingCandidate = {};
  Object.defineProperty(throwingCandidate, 'path', {
    enumerable: true,
    get() { throw new Error('getter exploded'); },
  });
  const getterResult = await enumerateCmsisDapV2Probes({
    listDevices: async () => [throwingCandidate, device()],
  });
  assert.equal(getterResult.ok, true);
  assert.deepEqual(getterResult.probes.map((probe) => probe.probeRef), [`winusb:1209:0001:${SERIAL}`]);
  assert.equal(getterResult.errors.length, 1);
  assert.equal(getterResult.errors[0].code, 'probe/invalid');
  assert.equal(getterResult.errors[0].reason, 'candidate-read-failed');

  const nonObjects = await enumerateCmsisDapV2Probes({ listDevices: async () => [null, 'device', device()] });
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
    dapInfo: { caps: 'x' },
  });
  const duplicatePath = [
    device({ path: winUsbPath({ instance: '7&b&0&0000' }), serialNumber: 'SN-DUP-B1' }),
    device({ path: winUsbPath({ instance: '7&b&0&0000' }), serialNumber: 'SN-DUP-B2' }),
  ];
  const all = [unique, validPeer, injectedPeer, ...duplicatePath];
  let checked = 0;
  for (const order of permutationsOf(all)) {
    const result = bindCmsisDapV2Candidates(order);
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
    const result = bindCmsisDapV2Candidates(order);
    assert.deepEqual(result.probes.map((probe) => probe.probeRef), ['winusb:1209:0001:SN-UNIQUE-A']);
    assert.equal(result.errors.length, 2);
    assert.deepEqual(result.errors.map((error) => error.reason).sort(), [
      'multiple-interfaces-for-serial',
      'multiple-interfaces-for-serial',
    ]);
  }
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
      listDevices: async () => {
        providerCalls += 1;
        return [
          device({ path: winUsbPath({ instance: '7&1&0&0000' }), serialNumber: 'SN-C' }),
          device({ path: winUsbPath({ instance: '7&2&0&0000' }), serialNumber: 'SN-C' }),
          device({ path: winUsbPath({ instance: '7&3&0&0000' }), serialNumber: 'SN-D' }),
          device({ path: winUsbPath({ instance: '7&3&0&0000' }), serialNumber: 'SN-E' }),
        ];
      },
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
