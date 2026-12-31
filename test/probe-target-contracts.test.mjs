import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ESP_USB_JTAG_PRODUCT_ID,
  ESP_USB_JTAG_VENDOR_ID,
  PROBE_PROTOCOL_IDS,
  PROBE_TRANSPORT_IDS,
  ProbeRegistry,
  assertProbeDescriptor,
  createProbeRegistry,
  discoveryProbeDescriptorOf,
  normalizeProbeDescriptor,
  physicalIdOf,
  probeDescriptorProblem,
} from '../host/probe-registry.js';
import {
  ESP32S3_TARGET_PROFILE,
  TARGET_ARCH_VALUES,
  TARGET_PROFILE_IDS,
  TargetProfileRegistry,
  assertTargetProfile,
  createDefaultTargetProfileRegistry,
  createTargetProfileRegistry,
  decodeEsp32S3Fault,
  parseTargetDeviceRef,
  targetProfileProblem,
  verifyEsp32S3Identity,
} from '../host/target-profile-registry.js';
import {
  DEBUG_READ_RANGES,
  DEBUG_REGISTER_NAMES,
  DEBUG_GATE_REQUIREMENTS,
  memoryRangeProblem,
  registerNameHasSideEffect,
} from '../host/debug-tools-contract.js';
import {
  MAC_PATTERN,
  WINDOWS_ESP32S3_PRODUCT_ID,
  WINDOWS_ESP32S3_VENDOR_ID,
  parseUsbInstanceId,
} from '../host/debug-probe-pnp.js';

const MAC = 'CC:68:C7:8D:B4:0C';

function probeInput(overrides = {}) {
  return {
    probeRef: 'usb-serial:/dev/ttyACM0',
    transport: 'usb-serial',
    protocol: 'esp-usb-jtag',
    vid: '303a',
    pid: '1001',
    serial: MAC.toLowerCase(),
    locator: '/dev/ttyACM0',
    identitySource: 'usb-serial-number',
    ...overrides,
  };
}

test('ProbeRegistry 契约：仅登记 esp-usb-jtag，规范化物理身份与稳定 probeRef', () => {
  assert.deepEqual([...PROBE_TRANSPORT_IDS], ['usb-serial']);
  assert.deepEqual([...PROBE_PROTOCOL_IDS], ['esp-usb-jtag']);
  assert.equal(ESP_USB_JTAG_VENDOR_ID, '303A');
  assert.equal(ESP_USB_JTAG_PRODUCT_ID, '1001');
  assert.equal(WINDOWS_ESP32S3_VENDOR_ID, ESP_USB_JTAG_VENDOR_ID);
  assert.equal(WINDOWS_ESP32S3_PRODUCT_ID, ESP_USB_JTAG_PRODUCT_ID);
  assert.equal(MAC_PATTERN.test(MAC), true);
  assert.equal(MAC_PATTERN.test('CC:68:C7:8D:B4'), false);
  assert.deepEqual(parseUsbInstanceId(`USB\\VID_303A&PID_1001&MI_00\\7&1&0&0000`), {
    raw: 'USB\\VID_303A&PID_1001&MI_00\\7&1&0&0000',
    vendorId: '303A',
    productId: '1001',
    mi: '00',
    suffix: '7&1&0&0000',
    isInterface: true,
  });

  const normalized = normalizeProbeDescriptor(probeInput());
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  assert.equal(normalized.value.vid, '303A');
  assert.equal(normalized.value.pid, '1001');
  assert.equal(normalized.value.serial, MAC);
  assert.equal(normalized.value.physicalId, `usb:303A:1001:${MAC}`);
  assert.equal(normalized.value.probeRef, 'usb-serial:/dev/ttyACM0');
  assert.deepEqual(normalized.value.capabilities, { serial: true, jtag: true });
  assert.equal(Object.isFrozen(normalized.value), true);
  assert.equal(probeDescriptorProblem(probeInput()), null);
  assert.equal(physicalIdOf({ vid: '303a', pid: '1001', serial: MAC }), `usb:303A:1001:${MAC}`);
  assert.equal(physicalIdOf({ vid: '303A', pid: '1001', serial: null }), null);

  const fromWindows = discoveryProbeDescriptorOf({
    probeRef: 'usb-serial:COM7',
    kind: 'usb-serial-function',
    locator: 'COM7',
    vendorId: '303a',
    productId: '1001',
    serialNumber: MAC,
    identitySource: 'windows-pnp-composite-parent-mac',
    jtagInterfaceId: 'USB\\VID_303A&PID_1001&MI_02\\7&1&0&0000',
  });
  assert.equal(fromWindows.ok, true, JSON.stringify(fromWindows));
  assert.equal(fromWindows.value.protocol, 'esp-usb-jtag');
  assert.equal(fromWindows.value.serial, MAC);
  assert.equal(fromWindows.value.capabilities.jtag, true);

  const fromLocator = discoveryProbeDescriptorOf({
    probeRef: `usb-jtag:${MAC}`,
    kind: 'usb-jtag',
    locator: `usb-jtag://303A:1001/${MAC}`,
    serial: MAC,
  });
  assert.equal(fromLocator.ok, true, JSON.stringify(fromLocator));
  assert.equal(fromLocator.value.vid, '303A');
  assert.equal(fromLocator.value.serial, MAC);
});

test('ProbeRegistry 契约反例：未知协议/传输/不完整身份/不支持 VID-PID 均结构化拒绝', () => {
  const cases = [
    [probeInput({ protocol: 'cmsis-dap-v2' }), 'probe/unsupported-protocol', 'unsupported-probe-protocol'],
    [probeInput({ protocol: 'stlink' }), 'probe/unsupported-protocol', 'unsupported-probe-protocol'],
    [probeInput({ transport: 'winusb' }), 'probe/unsupported-transport', 'unsupported-probe-transport'],
    [probeInput({ transport: 'hid' }), 'probe/unsupported-transport', 'unsupported-probe-transport'],
    [probeInput({ vid: null }), 'probe/identity-incomplete', 'probe-identity-incomplete'],
    [probeInput({ pid: '' }), 'probe/identity-incomplete', 'probe-identity-incomplete'],
    [probeInput({ serial: 'not-a-mac' }), 'probe/identity-incomplete', 'probe-identity-incomplete'],
    [probeInput({ serial: null }), 'probe/identity-incomplete', 'probe-identity-incomplete'],
    [probeInput({ probeRef: '' }), 'probe/identity-incomplete', 'probe-identity-incomplete'],
    [probeInput({ vid: '303B' }), 'probe/unsupported-device', 'unsupported-probe-identity'],
    [probeInput({ pid: '1002' }), 'probe/unsupported-device', 'unsupported-probe-identity'],
    [probeInput({ identitySource: 'guessed-source' }), 'probe/invalid', 'invalid-descriptor'],
  ];
  for (const [input, code, reason] of cases) {
    const parsed = normalizeProbeDescriptor(input);
    assert.equal(parsed.ok, false, `应拒绝 ${JSON.stringify(input)}`);
    assert.equal(parsed.code, code, JSON.stringify(input));
    assert.equal(parsed.reason, reason, JSON.stringify(input));
    assert.equal(parsed.details.reason, reason, JSON.stringify(input));
    assert.throws(() => assertProbeDescriptor(input), (error) => error.code === code && error.reason === reason);
  }
  assert.match(String(probeDescriptorProblem(null)), /must be an object/);
  assert.match(String(probeDescriptorProblem(probeInput({ protocol: 'jlink' }))), /unsupported probe protocol/);
});

test('ProbeRegistry 契约反例：重复注册/物理歧义/未找到/候选不完整禁止猜首个', () => {
  const registry = createProbeRegistry([probeInput()]);
  assert.equal(registry.get('usb-serial:/dev/ttyACM0').serial, MAC);
  assert.equal(registry.resolve({ probeRef: 'usb-serial:/dev/ttyACM0' }).ok, true);
  assert.throws(() => registry.register(probeInput()), (error) => error.code === 'probe/duplicate' && error.reason === 'duplicate-probe');
  assert.throws(
    () => registry.register(probeInput({ probeRef: 'usb-serial:/dev/ttyACM1' })),
    (error) => error.code === 'probe/duplicate' && error.reason === 'duplicate-physical-identity',
  );
  assert.equal(Object.isFrozen(registry.list()), false, 'list 返回新数组，内部状态不外泄');
  assert.equal(Object.isFrozen(registry.list()[0]), true);

  const fresh = new ProbeRegistry();
  const missing = fresh.resolve({ probeRef: 'usb-serial:/missing' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'probe/not-found');
  assert.equal(missing.error.details.reason, 'probe-not-found');

  const incomplete = fresh.resolvePhysical({ vid: '303A', pid: '1001', serial: null });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.error.code, 'probe/identity-incomplete');
  assert.equal(incomplete.error.details.reason, 'probe-identity-incomplete');
  const notFound = fresh.resolvePhysical({ vid: '303A', pid: '1001', serial: MAC });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.error.code, 'probe/not-found');

  fresh.register(probeInput());
  assert.equal(fresh.resolvePhysical({ vid: '303a', pid: '1001', serial: MAC.toLowerCase() }).ok, true);

  const empty = fresh.selectUniqueCandidates([]);
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, 'probe/not-found');

  const one = fresh.selectUniqueCandidates([{ probeRef: `usb-jtag:${MAC}`, locator: `usb-jtag://303A:1001/${MAC}`, serial: MAC }]);
  assert.equal(one.ok, true);
  assert.equal(one.probe.serial, MAC);

  const ambiguous = fresh.selectUniqueCandidates([
    { probeRef: 'usb-serial:/dev/ttyACM0', vendorId: '303A', productId: '1001', serialNumber: MAC },
    { probeRef: 'usb-serial:/dev/ttyACM1', vendorId: '303A', productId: '1001', serialNumber: MAC },
  ]);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'probe/ambiguous');
  assert.equal(ambiguous.error.details.reason, 'probe-ambiguous');
  assert.equal(ambiguous.error.details.candidates.length, 2);

  const incompleteCandidates = fresh.selectUniqueCandidates([
    { probeRef: 'usb-serial:/dev/ttyACM0', vendorId: '303A', productId: '1001', serialNumber: MAC },
    { probeRef: 'usb-serial:/dev/ttyACM1', vendorId: '303A', productId: '1001', serialNumber: 'fragment' },
  ]);
  assert.equal(incompleteCandidates.ok, false);
  assert.equal(incompleteCandidates.error.code, 'probe/identity-incomplete');
  assert.equal(incompleteCandidates.error.details.reason, 'probe-identity-incomplete');
});

test('TargetProfileRegistry 契约：esp32s3 区分架构与芯片，读区/寄存器/fault 行为不变', () => {
  assert.deepEqual([...TARGET_PROFILE_IDS], ['esp32s3']);
  assert.deepEqual([...TARGET_ARCH_VALUES], ['xtensa', 'arm-cortex-m', 'riscv']);
  assert.equal(ESP32S3_TARGET_PROFILE.profileRef, 'esp32s3');
  assert.equal(ESP32S3_TARGET_PROFILE.arch, 'xtensa');
  assert.equal(ESP32S3_TARGET_PROFILE.architecture.arch, 'xtensa');
  assert.equal(ESP32S3_TARGET_PROFILE.chip.name, 'esp32s3');
  assert.equal(ESP32S3_TARGET_PROFILE.chip.vendorId, '303A');
  assert.equal(ESP32S3_TARGET_PROFILE.architecture.vendorId, undefined, '架构描述不携带芯片 VID/PID');
  assert.equal(ESP32S3_TARGET_PROFILE.chip.deviceRefPattern instanceof RegExp, true);
  assert.equal(targetProfileProblem(ESP32S3_TARGET_PROFILE), null);

  assert.deepEqual(ESP32S3_TARGET_PROFILE.memoryRegions, DEBUG_READ_RANGES);
  assert.deepEqual(ESP32S3_TARGET_PROFILE.registerSchema.names, DEBUG_REGISTER_NAMES);
  assert.deepEqual(ESP32S3_TARGET_PROFILE.registerSchema.faultRegisters, ['epc1', 'exccause', 'excvaddr']);
  assert.equal(ESP32S3_TARGET_PROFILE.registerSchema.hasSideEffect('fifo'), registerNameHasSideEffect('fifo'));
  assert.equal(registerNameHasSideEffect('pc'), false);
  assert.equal(memoryRangeProblem('0x3fc88000', 4), null);
  assert.equal(memoryRangeProblem('0x3fc87ffc', 4), 'address is outside the declared readable SRAM ranges');

  assert.deepEqual(parseTargetDeviceRef(`esp32s3:${MAC.toLowerCase()}`), {
    deviceId: `esp32s3:${MAC}`,
    mac: MAC,
  });
  assert.equal(parseTargetDeviceRef(`usb-jtag:${MAC}`), null);
  assert.equal(parseTargetDeviceRef('esp32s3:CC:68:C7'), null);
  assert.equal(DEBUG_GATE_REQUIREMENTS.refs.profileRef.enum.join(','), 'esp32s3');

  const decoded = ESP32S3_TARGET_PROFILE.faultDecoder({
    registers: { epc1: '0x42000000', exccause: '0x1c', excvaddr: '0x0' },
  });
  assert.equal(decoded.ok, true);
  assert.equal(decoded.arch, 'xtensa');
  assert.equal(decoded.chip, 'esp32s3');
  assert.equal(decoded.epc, 0x42000000);
  assert.equal(decoded.cause, 0x1c);
  assert.equal(decoded.excvaddr, 0);
  assert.equal(decoded.fault, true);
  assert.deepEqual(decoded.registers, { epc1: '0x42000000', exccause: '0x1c', excvaddr: '0x0' });
  assert.equal(ESP32S3_TARGET_PROFILE.faultDecoder.decode, ESP32S3_TARGET_PROFILE.faultDecoder);
  assert.deepEqual([...ESP32S3_TARGET_PROFILE.faultDecoder.registerNames], ['epc1', 'exccause', 'excvaddr']);
  const missing = decodeEsp32S3Fault({});
  assert.equal(missing.ok, false);
  assert.equal(missing.fault, false);
  assert.deepEqual([...missing.missing], ['epc1', 'exccause', 'excvaddr']);
});

test('TargetProfileRegistry 契约：identityVerifier 只读校验，不启动进程', () => {
  assert.equal(verifyEsp32S3Identity.readOnly, true);
  const ok = ESP32S3_TARGET_PROFILE.identityVerifier({
    deviceRef: `esp32s3:${MAC}`,
    probe: { probeRef: 'usb-serial:COM7', mac: MAC },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.deviceId, `esp32s3:${MAC}`);
  assert.equal(ok.mac, MAC);
  assert.equal(ok.probeRef, 'usb-serial:COM7');

  const mismatch = ESP32S3_TARGET_PROFILE.identityVerifier({
    deviceRef: `esp32s3:${MAC}`,
    probe: { probeRef: 'usb-serial:COM7', mac: 'AA:BB:CC:DD:EE:FF' },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'target/identity-mismatch');
  assert.equal(mismatch.error.details.reason, 'target-identity-mismatch');

  const noProbeMac = ESP32S3_TARGET_PROFILE.identityVerifier({
    deviceRef: `esp32s3:${MAC}`,
    probe: { probeRef: 'usb-serial:COM7' },
  });
  assert.equal(noProbeMac.ok, false);
  assert.equal(noProbeMac.error.code, 'target/identity-incomplete');

  const invalidRef = ESP32S3_TARGET_PROFILE.identityVerifier({ deviceRef: 'esp32s3:bad', probe: { mac: MAC } });
  assert.equal(invalidRef.ok, false);
  assert.equal(invalidRef.error.code, 'target/identity-incomplete');
  assert.equal(invalidRef.error.details.reason, 'target-identity-incomplete');
});

test('TargetProfileRegistry 契约反例：重复注册/未知架构/非法 profile 结构化拒绝', () => {
  const registry = createDefaultTargetProfileRegistry();
  assert.equal(registry.resolve('esp32s3').ok, true);
  assert.equal(registry.has('esp32s3'), true);
  assert.deepEqual(registry.listByArch('xtensa').map((profile) => profile.profileRef), ['esp32s3']);
  assert.deepEqual(registry.listByArch('riscv'), []);

  const unknownProfile = registry.resolve('esp32c3');
  assert.equal(unknownProfile.ok, false);
  assert.equal(unknownProfile.error.code, 'target/unsupported-profile');
  assert.equal(unknownProfile.error.details.reason, 'unknown-profile');

  const empty = createTargetProfileRegistry();
  assert.equal(empty.resolve({ profileRef: 'esp32s3' }).ok, false);
  assert.throws(() => registry.register(ESP32S3_TARGET_PROFILE), (error) =>
    error.code === 'target/duplicate-profile' && error.reason === 'duplicate-profile');

  const unknownArch = {
    ...ESP32S3_TARGET_PROFILE,
    profileRef: 'mips-target',
    arch: 'mips',
    architecture: { ...ESP32S3_TARGET_PROFILE.architecture, arch: 'mips' },
  };
  assert.throws(() => new TargetProfileRegistry([unknownArch]), (error) =>
    error.code === 'target/unsupported-architecture' && error.reason === 'unsupported-architecture');
  assert.throws(() => assertTargetProfile(unknownArch), (error) => error.code === 'target/unsupported-architecture');

  assert.throws(() => assertTargetProfile({ ...ESP32S3_TARGET_PROFILE, memoryRegions: [] }), /memoryRegions/);
  assert.throws(() => assertTargetProfile({
    ...ESP32S3_TARGET_PROFILE,
    registerSchema: { ...ESP32S3_TARGET_PROFILE.registerSchema, names: ['pc', 'pc'] },
  }), /registerSchema\.names/);
  assert.throws(() => assertTargetProfile({ ...ESP32S3_TARGET_PROFILE, faultDecoder: null }), /faultDecoder/);
  assert.throws(() => assertTargetProfile({ ...ESP32S3_TARGET_PROFILE, identityVerifier: null }), /identityVerifier/);
  assert.match(String(targetProfileProblem(null)), /must be an object/);
});
