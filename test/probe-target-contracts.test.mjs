import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ESP32S3_PROBE_PROFILE,
  MAC_PATTERN,
  ProbeRegistry,
  assertProbeDescriptor,
  createProbeRegistry,
  discoveryProbeDescriptorOf,
  normalizeProbeDescriptor,
  physicalIdOf,
} from '../host/probe-registry.js';
import {
  ESP32S3_FAULT_REGISTER_NAMES,
  ESP32S3_TARGET_PROFILE,
  ESP32S3_TASK_SYMBOL_NAMES,
  TARGET_PROFILE_ESP32S3,
  TargetProfileRegistry,
  createDefaultTargetProfileRegistry,
  parseTargetDeviceRef,
  verifyEsp32S3Identity,
} from '../host/target-profile-registry.js';
import {
  DEBUG_GATE_REQUIREMENTS,
  DEBUG_READ_RANGES,
  DEBUG_REGISTER_NAMES,
  memoryRangeProblem,
  registerNameHasSideEffect,
} from '../host/debug-tools-contract.js';
import {
  WINDOWS_PNP_IDENTITY_SOURCE,
  parseUsbInstanceId,
  parseWindowsPnpJson,
} from '../host/debug-probe-pnp.js';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { actionHarness } from './action-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PNP_FIXTURE = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/windows-pnp-probe.json', import.meta.url)), 'utf8'));
const MAC = 'CC:68:C7:8D:B4:0C';
const OTHER_MAC = 'AA:BB:CC:DD:EE:02';
const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;
const tempDirs = [];
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function probeInput(overrides = {}) {
  return {
    probeRef: 'usb-serial:/dev/ttyACM0',
    transport: 'usb-serial',
    protocol: 'esp-usb-jtag',
    vid: '303a',
    pid: '1001',
    serial: MAC.toLowerCase(),
    ...overrides,
  };
}

function makeHarness({
  platform = 'linux',
  ports = [],
  enumerateProbes = undefined,
  pnpQuery = null,
  adapterFactory = null,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'skylight-contract-'));
  tempDirs.push(home);
  const devices = createDeviceService({ now: () => T0 });
  const created = [];
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => T0,
    platform,
    listSerialPorts: async () => ports,
    // OS/WinUSB 边界注入：默认 CMSIS-DAP v2 provider 不触达真实 PowerShell/WinUSB。
    readCmsisDapV2Devices: async () => [],
    ...(enumerateProbes === undefined ? {} : { enumerateProbes }),
    ...(pnpQuery === null ? {} : { pnpQuery }),
    ...(adapterFactory === null ? {} : {
      adapterFactory: (options) => {
        created.push(options);
        return adapterFactory(options);
      },
    }),
    requestTimeoutMs: 300,
    closeTimeoutMs: 300,
  });
  const harness = actionHarness({ services: { devices, debugTools }, now: () => T0 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const call = (action, params = {}) => harness.dispatcher.dispatchDebug(
    { action, params: { projectKey: PROJECT, ...params }, client: { kind: 'mcp', pid: 1 } },
    { token },
  );
  return { debugTools, devices, created, call, home };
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

function probePort(path, serialNumber) {
  return { path, vendorId: '303A', productId: '1001', serialNumber };
}

function fakeOpenOcdAdapter(options = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: 'normal', FAKE_OPENOCD_MAC: options.expectedSerial ?? MAC },
    expectedSerial: options.expectedSerial ?? MAC,
    adapterSerial: options.adapterSerial ?? options.expectedSerial ?? MAC,
    requestTimeoutMs: 1000,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 50,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(adapter);
  return {
    request: (request) => adapter.request(request),
    close: () => adapter.close(),
    stats: () => adapter.stats(),
    output: () => adapter.output(),
    diagnostics: () => adapter.diagnostics(),
  };
}

test('ProbeRegistry 契约：ESP32-S3 具名 profile、规范化物理身份与长 probeRef 不丢失', () => {
  assert.equal(ESP32S3_PROBE_PROFILE.targetProfileRef, TARGET_PROFILE_ESP32S3);
  assert.equal(ESP32S3_PROBE_PROFILE.transport, 'usb-serial');
  assert.equal(ESP32S3_PROBE_PROFILE.protocol, 'esp-usb-jtag');
  assert.equal(ESP32S3_PROBE_PROFILE.vendorId, '303A');
  assert.equal(ESP32S3_PROBE_PROFILE.productId, '1001');
  assert.deepEqual(ESP32S3_PROBE_PROFILE.capabilities, { serial: true, jtag: true });
  assert.equal(MAC_PATTERN.test(MAC), true);
  assert.equal(MAC_PATTERN.test('CC:68:C7:8D:B4'), false);
  assert.equal(WINDOWS_PNP_IDENTITY_SOURCE, ESP32S3_PROBE_PROFILE.identitySources[1]);
  assert.deepEqual(parseUsbInstanceId('USB\\VID_303A&PID_1001&MI_00\\7&1&0&0000'), {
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
  assert.deepEqual(normalized.value.capabilities, { serial: true, jtag: true });
  assert.equal(physicalIdOf({ vid: '303a', pid: '1001', serial: MAC }), `usb:303A:1001:${MAC}`);
  assert.equal(physicalIdOf({ vid: '303A', pid: '1001', serial: null }), null);

  const longRef = `usb-serial:${'x'.repeat(600)}`;
  assert.equal(normalizeProbeDescriptor(probeInput({ probeRef: longRef })).ok, true, '不得引入 512 字符截断/静默丢弃');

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

test('ProbeRegistry 契约反例：未知协议/不完整身份/不支持 VID-PID/重复注册结构化拒绝', () => {
  const cases = [
    [probeInput({ protocol: 'cmsis-dap-v2' }), 'probe/unsupported-protocol', 'unsupported-probe-protocol'],
    [probeInput({ protocol: 'stlink' }), 'probe/unsupported-protocol', 'unsupported-probe-protocol'],
    [probeInput({ transport: 'winusb' }), 'probe/unsupported-transport', 'unsupported-probe-transport'],
    [probeInput({ vid: null }), 'probe/identity-incomplete', 'probe-identity-incomplete'],
    [probeInput({ serial: 'not-a-mac' }), 'probe/identity-incomplete', 'probe-identity-incomplete'],
    [probeInput({ probeRef: '' }), 'probe/identity-incomplete', 'probe-identity-incomplete'],
    [probeInput({ vid: '303B' }), 'probe/unsupported-device', 'unsupported-probe-identity'],
    [probeInput({ pid: '1002' }), 'probe/unsupported-device', 'unsupported-probe-identity'],
  ];
  for (const [input, code, reason] of cases) {
    const parsed = normalizeProbeDescriptor(input);
    assert.equal(parsed.ok, false, `应拒绝 ${JSON.stringify(input)}`);
    assert.equal(parsed.code, code, JSON.stringify(input));
    assert.equal(parsed.reason, reason, JSON.stringify(input));
    assert.equal(parsed.details.reason, reason, JSON.stringify(input));
    assert.throws(() => assertProbeDescriptor(input), (error) => error.code === code && error.reason === reason);
  }

  const registry = createProbeRegistry([probeInput()]);
  assert.equal(registry.list().length, 1);
  assert.throws(() => registry.register(probeInput()), (error) => error.code === 'probe/duplicate' && error.reason === 'duplicate-probe');
  assert.throws(
    () => registry.register(probeInput({ probeRef: 'usb-serial:/dev/ttyACM1' })),
    (error) => error.code === 'probe/duplicate' && error.reason === 'duplicate-physical-identity',
  );
  const longRef = `usb-serial:${'x'.repeat(600)}`;
  const longRegistry = new ProbeRegistry([probeInput({ probeRef: longRef })]);
  assert.equal(longRegistry.list()[0].probeRef, longRef);
  assert.throws(() => new ProbeRegistry([], { profile: null }), /valid named probe profile/);
});

test('生产入口 debug_session.probes：defaultEnumerateProbes 经 ProbeRegistry 过滤无效/歧义候选', async (t) => {
  const unique = makeHarness({
    platform: 'linux',
    ports: [
      { path: 'COM11', vendorId: '303A', productId: '1001', serialNumber: MAC.toLowerCase() },
      { path: 'COM12', vendorId: '303A', productId: '1001', serialNumber: OTHER_MAC },
      { path: 'COM13', vendorId: '303A', productId: '1001', serialNumber: 'fragment-only' },
      { path: 'COM14', vendorId: '303B', productId: '1001', serialNumber: OTHER_MAC },
    ],
  });
  t.after(async () => { await unique.debugTools.dispose().catch(() => {}); });
  const probes = await unique.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.matched, 2);
  assert.equal(probes.value.enumeration.unrecognized, 1);
  assert.deepEqual(probes.value.probes.map((probe) => probe.probeRef).sort(), ['usb-serial:COM11', 'usb-serial:COM12']);
  assert.equal('bytes' in probes.value.probes[0], false);

  const dupMac = makeHarness({
    platform: 'linux',
    ports: [
      { path: 'COM21', vendorId: '303A', productId: '1001', serialNumber: MAC },
      { path: 'COM22', vendorId: '303A', productId: '1001', serialNumber: MAC.toLowerCase() },
    ],
  });
  t.after(async () => { await dupMac.debugTools.dispose().catch(() => {}); });
  const ambiguous = await dupMac.call('debug.session', { action: 'probes' });
  assert.equal(ambiguous.ok, true, JSON.stringify(ambiguous));
  assert.equal(ambiguous.value.enumeration.matched, 0);
  assert.equal(ambiguous.value.enumeration.unrecognized, 2);
  assert.deepEqual(ambiguous.value.probes, []);

  const dupPath = makeHarness({
    platform: 'linux',
    ports: [
      { path: 'COM31', vendorId: '303A', productId: '1001', serialNumber: 'fragment-only' },
      { path: 'COM31', vendorId: '303A', productId: '1001', serialNumber: OTHER_MAC },
    ],
  });
  t.after(async () => { await dupPath.debugTools.dispose().catch(() => {}); });
  const pathAmbiguous = await dupPath.call('debug.session', { action: 'probes' });
  assert.equal(pathAmbiguous.ok, true, JSON.stringify(pathAmbiguous));
  assert.equal(pathAmbiguous.value.enumeration.matched, 0);
  assert.equal(pathAmbiguous.value.enumeration.unrecognized, 2);
});

test('生产入口 debug_session.probes：组合冲突按完整候选集统计，任意遍历顺序结果一致', async (t) => {
  const triple = [
    probePort('COM31', MAC),
    probePort('COM31', OTHER_MAC),
    probePort('COM32', OTHER_MAC),
  ];
  for (const order of permutationsOf(triple)) {
    const label = order.map((port) => `${port.path}/${port.serialNumber}`).join(',');
    const harness = makeHarness({ platform: 'linux', ports: order });
    t.after(async () => { await harness.debugTools.dispose().catch(() => {}); });
    const probes = await harness.call('debug.session', { action: 'probes' });
    assert.equal(probes.ok, true, `${label} ${JSON.stringify(probes)}`);
    assert.equal(probes.value.enumeration.matched, 0, label);
    assert.equal(probes.value.enumeration.authorized, 0, label);
    assert.equal(probes.value.enumeration.unrecognized, 3, label);
    assert.deepEqual(probes.value.probes, [], label);
  }

  const cross = [
    probePort('COM31', MAC),
    probePort('COM31', OTHER_MAC),
    probePort('COM32', OTHER_MAC),
    probePort('COM33', MAC),
  ];
  for (const order of permutationsOf(cross)) {
    const label = order.map((port) => `${port.path}/${port.serialNumber}`).join(',');
    const harness = makeHarness({ platform: 'linux', ports: order });
    t.after(async () => { await harness.debugTools.dispose().catch(() => {}); });
    const probes = await harness.call('debug.session', { action: 'probes' });
    assert.equal(probes.ok, true, `${label} ${JSON.stringify(probes)}`);
    assert.equal(probes.value.enumeration.matched, 0, label);
    assert.equal(probes.value.enumeration.authorized, 0, label);
    assert.equal(probes.value.enumeration.unrecognized, 4, label);
    assert.deepEqual(probes.value.probes, [], label);
  }
});

test('生产入口 debug_session.probes：同路径两条均为合法 MAC 时全部排除', async (t) => {
  const ports = [probePort('COM41', MAC), probePort('COM41', OTHER_MAC)];
  for (const order of permutationsOf(ports)) {
    const label = order.map((port) => `${port.path}/${port.serialNumber}`).join(',');
    const harness = makeHarness({ platform: 'linux', ports: order });
    t.after(async () => { await harness.debugTools.dispose().catch(() => {}); });
    const probes = await harness.call('debug.session', { action: 'probes' });
    assert.equal(probes.ok, true, `${label} ${JSON.stringify(probes)}`);
    assert.equal(probes.value.enumeration.matched, 0, label);
    assert.equal(probes.value.enumeration.authorized, 0, label);
    assert.equal(probes.value.enumeration.unrecognized, 2, label);
    assert.deepEqual(probes.value.probes, [], label);
  }
});

test('生产入口 debug_session.open：路径/物理身份冲突在任意顺序下拒绝且不构造适配器', async (t) => {
  const cases = [
    {
      label: 'triple',
      ports: [
        probePort('COM31', MAC),
        probePort('COM31', OTHER_MAC),
        probePort('COM32', OTHER_MAC),
      ],
      attempts: [
        { probeRef: 'usb-serial:COM32', deviceRef: `esp32s3:${OTHER_MAC}` },
        { probeRef: 'usb-serial:COM31', deviceRef: `esp32s3:${MAC}` },
      ],
    },
    {
      label: 'cross',
      ports: [
        probePort('COM31', MAC),
        probePort('COM31', OTHER_MAC),
        probePort('COM32', OTHER_MAC),
        probePort('COM33', MAC),
      ],
      attempts: [
        { probeRef: 'usb-serial:COM32', deviceRef: `esp32s3:${OTHER_MAC}` },
        { probeRef: 'usb-serial:COM33', deviceRef: `esp32s3:${MAC}` },
      ],
    },
    {
      label: 'duplicate-path-legal-mac',
      ports: [probePort('COM41', MAC), probePort('COM41', OTHER_MAC)],
      attempts: [
        { probeRef: 'usb-serial:COM41', deviceRef: `esp32s3:${MAC}` },
        { probeRef: 'usb-serial:COM41', deviceRef: `esp32s3:${OTHER_MAC}` },
      ],
    },
  ];
  let requestIndex = 0;
  for (const testCase of cases) {
    for (const order of permutationsOf(testCase.ports)) {
      const label = `${testCase.label}:${order.map((port) => `${port.path}/${port.serialNumber}`).join(',')}`;
      const harness = makeHarness({ platform: 'linux', ports: order, adapterFactory: fakeOpenOcdAdapter });
      t.after(async () => { await harness.debugTools.dispose().catch(() => {}); });
      for (const attempt of testCase.attempts) {
        requestIndex += 1;
        const open = await harness.call('debug.session', {
          action: 'open',
          requestId: `open-conflict-${requestIndex}`,
          deviceRef: attempt.deviceRef,
          probeRef: attempt.probeRef,
          profileRef: 'esp32s3',
        });
        assert.equal(open.ok, false, `${label} ${JSON.stringify(open)}`);
        assert.equal(harness.created.length, 0, `${label} 不得构造适配器`);
      }
    }
  }
});

test('生产入口 debug_session.probes（Windows PnP）：默认枚举经 PnP 计划与 ProbeRegistry 输出既有形状', async (t) => {
  const ports = JSON.parse(PNP_FIXTURE.serialPortListRaw);
  const records = parseWindowsPnpJson(PNP_FIXTURE.pnpQueryStdout);
  const harness = makeHarness({
    platform: 'win32',
    ports,
    pnpQuery: async () => structuredClone(records),
  });
  t.after(async () => { await harness.debugTools.dispose().catch(() => {}); });
  const probes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.matched, 1);
  assert.equal(probes.value.enumeration.authorized, 1);
  assert.deepEqual(probes.value.enumeration.errors, []);
  assert.equal(probes.value.probes.length, 1);
  const probe = probes.value.probes[0];
  assert.equal(probe.probeRef, 'usb-serial:COM20');
  assert.equal(probe.mac, PNP_FIXTURE.mac);
  assert.equal(probe.identitySource, WINDOWS_PNP_IDENTITY_SOURCE);
  assert.equal(probe.jtagInterfaceId.endsWith('&MI_02\\7&1B84EADD&0&0002'), true);
  assert.equal('bytes' in probe, false);
});

test('TargetProfileRegistry 契约：仅具名 esp32s3/xtensa，读区/寄存器/身份校验与生产入口一致', () => {
  assert.equal(ESP32S3_TARGET_PROFILE.profileRef, TARGET_PROFILE_ESP32S3);
  assert.equal(ESP32S3_TARGET_PROFILE.arch, 'xtensa');
  assert.equal(ESP32S3_TARGET_PROFILE.chip.name, 'esp32s3');
  assert.equal(ESP32S3_TARGET_PROFILE.chip.deviceIdPrefix, 'esp32s3');
  assert.equal(ESP32S3_TARGET_PROFILE.chip.deviceRefPattern instanceof RegExp, true);
  assert.deepEqual(ESP32S3_TARGET_PROFILE.chip.taskSymbolNames, ESP32S3_TASK_SYMBOL_NAMES);
  assert.deepEqual(ESP32S3_TARGET_PROFILE.memoryRegions, DEBUG_READ_RANGES);
  assert.deepEqual(ESP32S3_TARGET_PROFILE.registerSchema.names, DEBUG_REGISTER_NAMES);
  assert.deepEqual(ESP32S3_TARGET_PROFILE.registerSchema.faultRegisters, ESP32S3_FAULT_REGISTER_NAMES);
  assert.equal(ESP32S3_TARGET_PROFILE.registerSchema.hasSideEffect('fifo'), registerNameHasSideEffect('fifo'));
  assert.equal(registerNameHasSideEffect('pc'), false);
  assert.equal(memoryRangeProblem('0x3fc88000', 4), null);
  assert.equal(memoryRangeProblem('0x3fc87ffc', 4), 'address is outside the declared readable SRAM ranges');
  assert.equal('faultDecoder' in ESP32S3_TARGET_PROFILE, false);

  assert.deepEqual(parseTargetDeviceRef(`esp32s3:${MAC.toLowerCase()}`), {
    deviceId: `esp32s3:${MAC}`,
    mac: MAC,
  });
  assert.equal(parseTargetDeviceRef(`usb-jtag:${MAC}`), null);
  assert.equal(parseTargetDeviceRef('esp32s3:CC:68:C7'), null);
  assert.equal(DEBUG_GATE_REQUIREMENTS.refs.profileRef.enum.join(','), 'esp32s3,stm32u5a5');

  const ok = verifyEsp32S3Identity({
    deviceRef: `esp32s3:${MAC}`,
    probe: { probeRef: 'usb-serial:COM7', mac: MAC },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.deviceId, `esp32s3:${MAC}`);
  assert.equal(ok.probeRef, 'usb-serial:COM7');
  const mismatch = verifyEsp32S3Identity({
    deviceRef: `esp32s3:${MAC}`,
    probe: { probeRef: 'usb-serial:COM7', mac: OTHER_MAC },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'target/identity-mismatch');
  assert.equal(mismatch.error.details.reason, 'target-identity-mismatch');
  const noProbeMac = verifyEsp32S3Identity({
    deviceRef: `esp32s3:${MAC}`,
    probe: { probeRef: 'usb-serial:COM7' },
  });
  assert.equal(noProbeMac.ok, false);
  assert.equal(noProbeMac.error.code, 'target/identity-incomplete');
});

test('TargetProfileRegistry 契约反例：重复注册/未知架构/未知 profile 结构化拒绝', () => {
  const registry = createDefaultTargetProfileRegistry();
  assert.equal(registry.get('esp32s3'), ESP32S3_TARGET_PROFILE);
  assert.equal(registry.resolve('esp32s3').ok, true);
  const unknownProfile = registry.resolve('espressif-riscv');
  assert.equal(unknownProfile.ok, false);
  assert.equal(unknownProfile.error.code, 'target/unsupported-profile');
  assert.equal(unknownProfile.error.details.reason, 'unknown-profile');

  assert.throws(() => registry.register(ESP32S3_TARGET_PROFILE), (error) =>
    error.code === 'target/duplicate-profile' && error.reason === 'duplicate-profile');

  const unknownArch = {
    ...ESP32S3_TARGET_PROFILE,
    profileRef: 'riscv-target',
    arch: 'riscv',
  };
  assert.throws(() => new TargetProfileRegistry([unknownArch]), (error) =>
    error.code === 'target/unsupported-architecture' && error.reason === 'unsupported-architecture');
  assert.throws(() => new TargetProfileRegistry([{ ...ESP32S3_TARGET_PROFILE, memoryRegions: [] }]), /memoryRegions/);
  assert.throws(() => new TargetProfileRegistry([{
    ...ESP32S3_TARGET_PROFILE,
    registerSchema: { ...ESP32S3_TARGET_PROFILE.registerSchema, names: ['pc', 'pc'] },
  }]), /registerSchema\.names/);
  assert.throws(() => new TargetProfileRegistry([{ ...ESP32S3_TARGET_PROFILE, identityVerifier: null }]), /identityVerifier/);
});

test('生产入口 debug_session.open：profile 白名单与 probe/device 身份校验拒绝前不构造适配器', async (t) => {
  const probes = async () => [{
    probeRef: `usb-jtag:${MAC}`,
    kind: 'usb-jtag',
    locator: `usb-jtag://303A:1001/${MAC}`,
    serial: MAC,
    serialNumber: MAC,
    mac: MAC,
    present: true,
    recognized: true,
  }];
  const rejected = makeHarness({ enumerateProbes: probes });
  t.after(async () => { await rejected.debugTools.dispose().catch(() => {}); });
  const mismatched = await rejected.call('debug.session', {
    action: 'open',
    requestId: 'open-contract-mismatch',
    deviceRef: `esp32s3:${OTHER_MAC}`,
    probeRef: `usb-jtag:${MAC}`,
    profileRef: 'esp32s3',
  });
  assert.equal(mismatched.ok, false, JSON.stringify(mismatched));
  assert.equal(mismatched.error.code, 'permission_denied');
  assert.equal(mismatched.error.details.reason, 'device-mismatch');
  assert.equal(rejected.created.length, 0);

  const badProfile = await rejected.call('debug.session', {
    action: 'open',
    requestId: 'open-contract-profile',
    deviceRef: `esp32s3:${MAC}`,
    probeRef: `usb-jtag:${MAC}`,
    profileRef: 'espressif-riscv',
  });
  assert.equal(badProfile.ok, false, JSON.stringify(badProfile));
  assert.equal(badProfile.error.code, 'unsupported');
  assert.equal(badProfile.error.details.reason, 'profile-unsupported');

  const opened = makeHarness({ enumerateProbes: probes, adapterFactory: fakeOpenOcdAdapter });
  t.after(async () => { await opened.debugTools.dispose().catch(() => {}); });
  const open = await opened.call('debug.session', {
    action: 'open',
    requestId: 'open-contract-ok',
    deviceRef: `esp32s3:${MAC}`,
    probeRef: `usb-jtag:${MAC}`,
    profileRef: 'esp32s3',
  });
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(opened.created.length, 1);
  assert.equal(opened.created[0].expectedSerial, MAC);
  const close = await opened.call('debug.session', {
    action: 'close',
    devSessionId: open.value.session.sessionId,
    generation: open.value.session.generation,
  });
  assert.equal(close.ok, true, JSON.stringify(close));
});
