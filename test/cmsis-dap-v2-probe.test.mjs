import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  return { path: winUsbPath(), serialNumber: SERIAL, ...overrides };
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

test('parseWinUsbDevicePath：严格解析标准/无 MI 路径并结构化拒绝非法路径', () => {
  const standard = parseWinUsbDevicePath(winUsbPath());
  assert.equal(standard.ok, true);
  assert.equal(standard.value.vendorId, '1209');
  assert.equal(standard.value.productId, '0001');
  assert.equal(standard.value.interfaceNumber, '00');
  assert.equal(standard.value.instanceId, INSTANCE);
  assert.equal(standard.value.interfaceGuid, GUID);
  assert.equal(standard.value.pathKey, `winusb:${standard.value.canonicalPath}`);
  assert.equal(standard.value.canonicalPath.startsWith('USB#VID_1209&PID_0001&MI_00#'), true);

  const withoutMi = parseWinUsbDevicePath(winUsbPath({ mi: null }));
  assert.equal(withoutMi.ok, true);
  assert.equal(withoutMi.value.interfaceNumber, null);

  const invalidPaths = [
    '',
    '   ',
    'usb#vid_1209&pid_0001&mi_00#7&1&0&0000#{a5dcbf10-6530-11d2-901f-00c04fb951ed}',
    `\\\\?\\hid#vid_1209&pid_0001&mi_00#${INSTANCE}#{${GUID}}`,
    `\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}`,
    `\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#{not-a-guid}`,
    `\\\\?\\usb#vid_120g&pid_0001&mi_00#${INSTANCE}#{${GUID}}`,
    `\\\\?\\usb#vid_1209&pid_0001&mi_0#${INSTANCE}#{${GUID}}`,
    `\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#{${GUID}} `,
    ` \\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#{${GUID}}`,
    `\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}\u0000#{${GUID}}`,
    `\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#extra#{${GUID}}`,
    `\\\\?\\usb#vid_1209&pid_0001&mi_00#${'a'.repeat(1100)}#{${GUID}}`,
    null,
    42,
  ];
  for (const value of invalidPaths) {
    const parsed = parseWinUsbDevicePath(value);
    assert.equal(parsed.ok, false, JSON.stringify(value));
    assert.equal(parsed.error.code, 'probe/invalid-path', JSON.stringify(value));
    assert.equal(parsed.error.reason, 'winusb-path-invalid', JSON.stringify(value));
  }
});

test('CMSIS-DAP v2 标准 1209:0001 成功绑定：描述符/物理身份/路径定位与 profile 能力', async () => {
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.transport, 'winusb');
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.protocol, 'cmsis-dap-v2');
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.vendorId, '1209');
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.productId, '0001');
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.vidPidWhitelist, [{ vendorId: '1209', productId: '0001' }]);
  assert.equal(CMSIS_DAP_V2_PROBE_PROFILE.serialPattern, CMSIS_DAP_V2_SERIAL_PATTERN);
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.capabilities, { swd: true, jtag: true });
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
  assert.equal(probe.identitySource, 'winusb-serial-number');
  assert.deepEqual(probe.capabilities, CMSIS_DAP_V2_PROBE_PROFILE.capabilities);
  assert.equal(Object.isFrozen(probe), true);
  assert.equal(Object.isFrozen(probe.capabilities), true);

  const descriptor = normalizeProbeDescriptor({
    probeRef: probe.probeRef,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    vid: '1209',
    pid: '0001',
    serial: SERIAL,
  }, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(descriptor.ok, true, JSON.stringify(descriptor));
  assert.equal(descriptor.value.physicalId, `usb:1209:0001:${SERIAL}`);
  assert.deepEqual(descriptor.value.capabilities, CMSIS_DAP_V2_PROBE_PROFILE.capabilities);

  const registry = createProbeRegistry([], { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  registry.register(descriptor.value);
  assert.equal(registry.list().length, 1);
  assert.throws(() => registry.register({
    probeRef: probe.probeRef,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    vid: '1209',
    pid: '0001',
    serial: SERIAL,
  }), (error) => error.code === 'probe/duplicate' && error.reason === 'duplicate-probe');
  assert.throws(() => registry.register({
    probeRef: 'winusb:1209:0001:other-ref',
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    vid: '1209',
    pid: '0001',
    serial: SERIAL,
  }), (error) => error.code === 'probe/duplicate' && error.reason === 'duplicate-physical-identity');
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

  const customRejectedByDefault = normalizeProbeDescriptor({
    probeRef: 'winusb:C251:F00A:SN1',
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    vid: 'c251',
    pid: 'f00a',
    serial: SERIAL,
  }, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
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

  assert.throws(() => createCmsisDapV2ProbeProfile({ vidPidWhitelist: [] }), /non-empty array/);
  assert.throws(() => createCmsisDapV2ProbeProfile({ vidPidWhitelist: ['1209'] }), /VID:PID/);
  assert.throws(() => createCmsisDapV2ProbeProfile({ vendorId: 'xyz', productId: '0001' }), /vid and pid/);
  assert.equal(ESP32S3_PROBE_PROFILE.transport, 'usb-serial');
  assert.equal(new ProbeRegistry([], { profile: customProfile }).list().length, 0);
});

test('缺序列号/非法序列号拒绝：仅路径实例段不能冒充序列号', async () => {
  const missingSerial = bindCmsisDapV2Candidates([
    { path: winUsbPath({ instance: SERIAL }) },
  ]);
  assert.deepEqual(missingSerial.probes, []);
  assert.equal(missingSerial.errors.length, 1);
  assert.equal(missingSerial.errors[0].code, 'probe/identity-incomplete');
  assert.equal(missingSerial.errors[0].reason, 'serial-missing');

  for (const serialNumber of ['', '   ', null, undefined]) {
    const result = bindCmsisDapV2Candidates([{ path: winUsbPath(), serialNumber }]);
    assert.deepEqual(result.probes, [], String(serialNumber));
    assert.equal(result.errors[0].reason, 'serial-missing', String(serialNumber));
  }
  for (const serialNumber of [' SN-TRIM', 'SN-TRIM ', 'SN WITH SPACE', 'SN/SLASH', 'SN#HASH', 'A'.repeat(129), 'SN\u0000X']) {
    const result = bindCmsisDapV2Candidates([{ path: winUsbPath(), serialNumber }]);
    assert.deepEqual(result.probes, [], JSON.stringify(serialNumber));
    assert.equal(result.errors[0].code, 'probe/identity-incomplete', JSON.stringify(serialNumber));
    assert.equal(result.errors[0].reason, 'serial-invalid', JSON.stringify(serialNumber));
  }
  const conflict = bindCmsisDapV2Candidates([
    { path: winUsbPath(), serial: SERIAL, serialNumber: OTHER_SERIAL },
  ]);
  assert.deepEqual(conflict.probes, []);
  assert.equal(conflict.errors[0].code, 'probe/identity-mismatch');
  assert.equal(conflict.errors[0].reason, 'serial-mismatch');

  const paddedDescriptor = normalizeProbeDescriptor({
    probeRef: `winusb:1209:0001:${SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    vid: '1209',
    pid: '0001',
    serial: ` ${SERIAL} `,
  }, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(paddedDescriptor.ok, false);
  assert.equal(paddedDescriptor.reason, 'probe-identity-incomplete');

  const enumerated = await enumerateCmsisDapV2Probes({ listDevices: async () => [{ path: winUsbPath() }] });
  assert.equal(enumerated.ok, true);
  assert.deepEqual(enumerated.probes, []);
  assert.equal(enumerated.errors[0].reason, 'serial-missing');
});

test('冲突反例：重复路径/多接口歧义/路径与身份不一致/注入能力字段全部结构化拒绝', () => {
  const duplicatePath = bindCmsisDapV2Candidates([
    device({ path: winUsbPath(), serialNumber: SERIAL }),
    device({ path: winUsbPath(), serialNumber: OTHER_SERIAL }),
  ]);
  assert.deepEqual(duplicatePath.probes, []);
  assert.equal(duplicatePath.errors.length, 2);
  assert.deepEqual(duplicatePath.errors.map((error) => [error.code, error.reason]), [
    ['probe/ambiguous', 'duplicate-winbus-path'],
    ['probe/ambiguous', 'duplicate-winbus-path'],
  ]);

  const multiInterface = bindCmsisDapV2Candidates([
    device({ path: winUsbPath({ mi: '00', instance: '7&1&0&0000' }), serialNumber: SERIAL }),
    device({ path: winUsbPath({ mi: '01', instance: '7&1&0&0001' }), serialNumber: SERIAL }),
  ]);
  assert.deepEqual(multiInterface.probes, []);
  assert.equal(multiInterface.errors.length, 2);
  for (const error of multiInterface.errors) {
    assert.equal(error.code, 'probe/ambiguous');
    assert.equal(error.reason, 'multiple-interfaces-for-serial');
  }

  const duplicateIdentity = bindCmsisDapV2Candidates([
    device({ path: winUsbPath({ instance: '7&1&0&0000' }), serialNumber: SERIAL }),
    device({ path: winUsbPath({ instance: '7&1&0&0001' }), serialNumber: SERIAL }),
  ]);
  assert.deepEqual(duplicateIdentity.probes, []);
  for (const error of duplicateIdentity.errors) {
    assert.equal(error.reason, 'multiple-interfaces-for-serial');
  }

  const identityCases = [
    [device({ vid: '1208' }), 'winusb-identity-mismatch'],
    [device({ vendorId: '1208' }), 'winusb-identity-mismatch'],
    [device({ pid: '0002' }), 'winusb-identity-mismatch'],
    [device({ productId: '0002' }), 'winusb-identity-mismatch'],
    [device({ mi: '01' }), 'winusb-identity-mismatch'],
    [device({ interfaceNumber: 1 }), 'winusb-identity-mismatch'],
  ];
  for (const [candidate, reason] of identityCases) {
    const result = bindCmsisDapV2Candidates([candidate]);
    assert.deepEqual(result.probes, [], JSON.stringify(candidate));
    assert.equal(result.errors[0].code, 'probe/identity-mismatch', JSON.stringify(candidate));
    assert.equal(result.errors[0].reason, reason, JSON.stringify(candidate));
  }

  const pathConflict = bindCmsisDapV2Candidates([
    device({ path: winUsbPath(), devicePath: winUsbPath({ instance: '7&2&0&0000' }) }),
  ]);
  assert.deepEqual(pathConflict.probes, []);
  assert.equal(pathConflict.errors[0].code, 'probe/invalid-path');
  assert.equal(pathConflict.errors[0].reason, 'winusb-path-conflict');

  const missingPath = bindCmsisDapV2Candidates([{ serialNumber: SERIAL }]);
  assert.deepEqual(missingPath.probes, []);
  assert.equal(missingPath.errors[0].reason, 'winusb-path-missing');

  const malformedPath = bindCmsisDapV2Candidates([
    { path: 'usb#vid_1209&pid_0001#SN#guid', serialNumber: SERIAL },
  ]);
  assert.deepEqual(malformedPath.probes, []);
  assert.equal(malformedPath.errors[0].code, 'probe/invalid-path');
  assert.equal(malformedPath.errors[0].reason, 'winusb-path-invalid');

  for (const injected of [
    { capabilities: { swd: false, jtag: false } },
    { capabilities: { swd: true, jtag: true } },
    { caps: '0100' },
    { dapInfo: { protocol: '2.1.1', caps: '0100' } },
    { protocolVersion: '2.1.1' },
    { features: ['swd'] },
  ]) {
    const result = bindCmsisDapV2Candidates([device(injected)]);
    assert.deepEqual(result.probes, [], JSON.stringify(injected));
    assert.equal(result.errors.length, 1, JSON.stringify(injected));
    assert.equal(result.errors[0].code, 'probe/capability-injected', JSON.stringify(injected));
    assert.equal(result.errors[0].reason, 'injected-probe-capability', JSON.stringify(injected));
  }

  const injectedDescriptor = normalizeProbeDescriptor({
    probeRef: `winusb:1209:0001:${SERIAL}`,
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    vid: '1209',
    pid: '0001',
    serial: SERIAL,
    capabilities: { swd: false, jtag: false },
  }, { profile: CMSIS_DAP_V2_PROBE_PROFILE });
  assert.equal(injectedDescriptor.ok, false);
  assert.equal(injectedDescriptor.code, 'probe/capability-injected');
  assert.equal(injectedDescriptor.reason, 'injected-probe-capability');
  assert.equal(injectedDescriptor.details.field, 'capabilities');

  const nonObject = bindCmsisDapV2Candidates([null, 'device']);
  assert.deepEqual(nonObject.probes, []);
  assert.equal(nonObject.errors.length, 2);
  for (const error of nonObject.errors) {
    assert.equal(error.code, 'probe/invalid');
    assert.equal(error.reason, 'invalid-descriptor');
  }
});

test('遍历顺序无关：完整候选集冲突统计在任意顺序下结果一致，独立唯一设备保留', () => {
  const unique = device({
    path: winUsbPath({ instance: '7&a&0&0000' }),
    serialNumber: 'SN-UNIQUE-A',
  });
  const duplicatePath = [
    device({ path: winUsbPath({ instance: '7&b&0&0000' }), serialNumber: 'SN-DUP-B1' }),
    device({ path: winUsbPath({ instance: '7&b&0&0000' }), serialNumber: 'SN-DUP-B2' }),
  ];
  const multiInterface = [
    device({ path: winUsbPath({ mi: '00', instance: '7&c&0&0000' }), serialNumber: 'SN-MULTI-C' }),
    device({ path: winUsbPath({ mi: '01', instance: '7&c&0&0001' }), serialNumber: 'SN-MULTI-C' }),
  ];
  const all = [unique, ...duplicatePath, ...multiInterface];
  let checked = 0;
  for (const order of permutationsOf(all)) {
    const result = bindCmsisDapV2Candidates(order);
    assert.deepEqual(result.probes.map((probe) => probe.probeRef), ['winusb:1209:0001:SN-UNIQUE-A']);
    assert.equal(result.unrecognized, 4);
    assert.equal(result.errors.length, 4);
    assert.deepEqual(result.errors.map((error) => error.reason).sort(), [
      'duplicate-winbus-path',
      'duplicate-winbus-path',
      'multiple-interfaces-for-serial',
      'multiple-interfaces-for-serial',
    ]);
    checked += 1;
  }
  assert.equal(checked, 120);

  const conflictOnly = [...duplicatePath, ...multiInterface];
  for (const order of permutationsOf(conflictOnly)) {
    const result = bindCmsisDapV2Candidates(order);
    assert.deepEqual(result.probes, []);
    assert.equal(result.errors.length, 4);
  }
});

test('枚举 fail closed：未注入 provider 不触真实枚举；冲突场景不调用真实入口且不创建适配器', async () => {
  const source = readFileSync(MODULE_PATH, 'utf8');
  assert.equal(/(?:from\s+['"](?:node:)?child_process['"]|from\s+['"]serialport['"]|from\s+['"]koffi['"]|navigator\.usb|import\s*\(\s*['"](?:node:)?child_process['"])/.test(source), false);

  const noProvider = await enumerateCmsisDapV2Probes();
  assert.equal(noProvider.ok, false);
  assert.equal(noProvider.failed, true);
  assert.deepEqual(noProvider.probes, []);
  assert.equal(noProvider.errors.length, 1);
  assert.equal(noProvider.errors[0].code, 'probe/enumeration-unavailable');
  assert.equal(noProvider.errors[0].reason, 'winusb-enumeration-provider-missing');

  const providerFailure = await enumerateCmsisDapV2Probes({
    listDevices: async () => { throw new Error('provider offline'); },
  });
  assert.equal(providerFailure.ok, false);
  assert.equal(providerFailure.failed, true);
  assert.deepEqual(providerFailure.probes, []);
  assert.equal(providerFailure.errors[0].reason, 'winusb-enumeration-failed');
  assert.equal(providerFailure.errors[0].message.includes('provider offline'), true);

  const invalidResponse = await enumerateCmsisDapV2Probes({ listDevices: async () => ({ devices: [] }) });
  assert.equal(invalidResponse.ok, false);
  assert.equal(invalidResponse.failed, true);
  assert.deepEqual(invalidResponse.probes, []);
  assert.equal(invalidResponse.errors[0].reason, 'winusb-enumeration-invalid-response');

  let providerCalls = 0;
  let realEnumerationCalls = 0;
  let adapterFactoryCalls = 0;
  const realEnumeration = () => {
    realEnumerationCalls += 1;
    throw new Error('real device enumeration must not be called');
  };
  const adapterFactory = () => {
    adapterFactoryCalls += 1;
    throw new Error('adapter must not be created');
  };
  const conflict = await enumerateCmsisDapV2Probes({
    listDevices: async () => {
      providerCalls += 1;
      return [
        device({ path: winUsbPath(), serialNumber: SERIAL }),
        device({ path: winUsbPath(), serialNumber: OTHER_SERIAL }),
        device({ path: winUsbPath({ mi: '00', instance: '7&1&0&0000' }), serialNumber: 'SN-C' }),
        device({ path: winUsbPath({ mi: '01', instance: '7&1&0&0001' }), serialNumber: 'SN-C' }),
      ];
    },
    realEnumeration,
    adapterFactory,
  });
  assert.equal(providerCalls, 1);
  assert.equal(realEnumerationCalls, 0);
  assert.equal(adapterFactoryCalls, 0);
  assert.equal(conflict.ok, true);
  assert.deepEqual(conflict.probes, []);
  assert.equal(conflict.errors.length, 4);
  assert.equal(conflict.unrecognized, 4);
  for (const error of conflict.errors) {
    assert.equal(error.code, 'probe/ambiguous');
    assert.equal('adapter' in error, false);
  }
});
