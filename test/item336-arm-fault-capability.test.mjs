import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARM_CORTEX_M4_FAULT_REGISTER_NAMES,
  STM32U5A5_TARGET_PROFILE,
  TARGET_PROFILE_ESP32S3,
  TARGET_PROFILE_STM32U5A5,
} from '../host/target-profile-registry.js';
import { CMSIS_DAP_V2_PROBE_PROFILE } from '../host/probe-registry.js';
import {
  DEBUG_OPENOCD_CAPABILITY_MATRIX,
  DEBUG_OPENOCD_EXPECTED_VERSION,
  DEBUG_OPENOCD_FAULT_SNAPSHOT_STATUSES,
  DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  DEBUG_OPENOCD_PROFILE_SWD,
  DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
  DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
  DEBUG_OPENOCD_STM32U5_TARGET_NAME,
  createOpenOcdAdapter,
  resolveOpenOcdFaultSnapshotCapability,
} from '../host/debug-openocd-adapter.js';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { actionHarness } from './action-harness.mjs';

/**
 * item 336 P2：ARM fault 快照读取的固定版本能力矩阵与结构化诊断回归。
 * 只使用假 OpenOCD 子进程与本机 Tcl socket；不启动真实 OpenOCD、不访问探针/设备。
 * 假进程测试只证明 Host 软件接口，不代表真实固定版本 OpenOCD/硬件已支持完整故障诊断。
 */

const SWD_FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd-swd.mjs', import.meta.url));
const U5_SERIAL = 'SN-U5-TEST-0001';
const U5_UID = '0123456789ABCDEF01234567';
const U5_FAULT_REGISTERS = ['cfsr', 'hfsr', 'mmfar', 'bfar', 'dfsr', 'sfsr', 'sfar'];
const M4_FAULT_REGISTERS = ['cfsr', 'hfsr', 'mmfar', 'bfar', 'dfsr'];
const U5_FAULT_VALUES = Object.freeze({
  cfsr: '0x00000000',
  hfsr: '0x40000000',
  mmfar: '0x00000000',
  bfar: '0x00000000',
  dfsr: '0x00000000',
  sfsr: '0x00000000',
  sfar: '0x00000000',
});
const expectedFaultValuesExcept = (...missing) => {
  const missingSet = new Set(missing);
  return Object.fromEntries(
    Object.entries(U5_FAULT_VALUES).filter(([name]) => !missingSet.has(name)),
  );
};

const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
});

function u5FakeEnv(mode, extra = {}) {
  return {
    ...process.env,
    FAKE_OPENOCD_MODE: mode,
    FAKE_OPENOCD_VERSION: DEBUG_OPENOCD_EXPECTED_VERSION,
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

function makeU5Adapter({ mode = 'normal', env = {} } = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [SWD_FIXTURE],
    scriptsDir: process.cwd(),
    targetProfile: TARGET_PROFILE_STM32U5A5,
    probe: CMSIS_DAP_V2_PROBE_PROFILE,
    adapterSerial: U5_SERIAL,
    expectedSerial: U5_SERIAL,
    env: u5FakeEnv(mode, env),
    startupTimeoutMs: 5000,
    requestTimeoutMs: 1200,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 50,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(adapter);
  return adapter;
}

async function openU5Service(t, { mode = 'normal', env = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'item336-fault-'));
  let disposeTools = null;
  t.after(async () => {
    await disposeTools?.();
    rmSync(home, { recursive: true, force: true });
  });
  const probe = {
    probeRef: `winusb:1209:0001:${U5_SERIAL}`,
    id: CMSIS_DAP_V2_PROBE_PROFILE.id,
    kind: 'winusb',
    transport: 'winusb',
    protocol: 'cmsis-dap-v2',
    verifiedCapabilities: { ...CMSIS_DAP_V2_PROBE_PROFILE.capabilities },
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
    env: {
      ...process.env,
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => 1000,
    enumerateProbes: async () => [probe],
    adapterFactory: () => {
      adapter = makeU5Adapter({ mode, env });
      return adapter;
    },
    requestTimeoutMs: 1500,
    closeTimeoutMs: 1000,
  });
  disposeTools = () => debugTools.dispose();
  const harness = actionHarness({ services: { devices, debugTools }, now: () => 1000 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: 'project-u5' }).token;
  const call = (toolAction, params = {}) => harness.dispatcher.dispatchDebug({
    action: toolAction,
    params: { projectKey: 'project-u5', ...params },
    client: { kind: 'mcp', pid: 1 },
  }, { token });
  const opened = await call('debug.session', {
    action: 'open',
    requestId: `item336-open-${mode}`,
    profileRef: TARGET_PROFILE_STM32U5A5,
    deviceRef: `stm32u5a5:${U5_UID}`,
    probeRef: probe.probeRef,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sessionId = opened.value.session.sessionId;
  const generation = opened.value.session.generation;
  const halted = await call('debug.control', {
    action: 'halt', devSessionId: sessionId, generation, requestId: `item336-halt-${mode}`,
  });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  return {
    call,
    opened,
    sessionId,
    generation,
    getAdapter: () => adapter,
    close: () => call('debug.session', { action: 'close', devSessionId: sessionId, generation }),
  };
}

test('item 336 P2: 固定版本 fault 能力矩阵区分 unverified/unsupported，并声明仅证明软件接口', () => {
  assert.deepEqual([...DEBUG_OPENOCD_FAULT_SNAPSHOT_STATUSES], ['verified', 'unverified', 'unsupported']);
  const swdTarget = DEBUG_OPENOCD_CAPABILITY_MATRIX[DEBUG_OPENOCD_PROFILE_SWD].targets.stm32u5a5;
  assert.equal(Object.isFrozen(swdTarget.faultSnapshot), true);
  assert.equal(swdTarget.faultSnapshot.transport, 'generic-reg');
  assert.deepEqual(swdTarget.faultSnapshot.registers, U5_FAULT_REGISTERS);
  assert.deepEqual(Object.keys(swdTarget.faultSnapshot.versions), swdTarget.allowedVersions);
  for (const version of swdTarget.allowedVersions) {
    assert.equal(DEBUG_OPENOCD_FAULT_SNAPSHOT_STATUSES.includes(swdTarget.faultSnapshot.versions[version]), true);
    assert.equal(swdTarget.faultSnapshot.versions[version], 'unverified',
      `${version} 没有真实 OpenOCD/硬件 fault 诊断证据，不得标记为 verified`);
  }
  assert.match(swdTarget.faultSnapshot.note, /generic reg/i);
  assert.match(swdTarget.faultSnapshot.note, /fake-process/i);
  assert.match(swdTarget.faultSnapshot.note, /software interface only/i);
  assert.match(swdTarget.faultSnapshot.note, /unverified/i);

  const f4Target = DEBUG_OPENOCD_CAPABILITY_MATRIX[DEBUG_OPENOCD_PROFILE_SWD].targets.stm32f4x;
  assert.equal(Object.isFrozen(f4Target.faultSnapshot), true);
  assert.equal(f4Target.faultSnapshot.transport, 'generic-reg');
  assert.deepEqual(f4Target.faultSnapshot.registers, M4_FAULT_REGISTERS);
  assert.deepEqual(f4Target.faultSnapshot.registers, ARM_CORTEX_M4_FAULT_REGISTER_NAMES);
  for (const trustZoneOnly of ['sfsr', 'sfar']) {
    assert.equal(f4Target.faultSnapshot.registers.includes(trustZoneOnly), false,
      `stm32f4x Cortex-M4 不得声明 TrustZone 专用寄存器 ${trustZoneOnly}`);
  }
  assert.deepEqual(Object.keys(f4Target.faultSnapshot.versions), f4Target.allowedVersions);
  for (const version of f4Target.allowedVersions) {
    assert.equal(f4Target.faultSnapshot.versions[version], 'unverified',
      `stm32f4x ${version} 没有真实证据，不得标记为 verified`);
  }

  const espTarget = DEBUG_OPENOCD_CAPABILITY_MATRIX[DEBUG_OPENOCD_PROFILE_ESP32_JTAG].targets[TARGET_PROFILE_ESP32S3];
  assert.equal(Object.isFrozen(espTarget.faultSnapshot), true);
  assert.equal(espTarget.faultSnapshot.transport, 'generic-reg');
  assert.deepEqual(espTarget.faultSnapshot.registers, ['epc1', 'exccause', 'excvaddr']);
  assert.deepEqual(Object.keys(espTarget.faultSnapshot.versions), espTarget.allowedVersions);
  for (const version of espTarget.allowedVersions) {
    assert.equal(espTarget.faultSnapshot.versions[version], 'unverified',
      `esp32s3 ${version} 没有真实证据，不得标记为 verified`);
  }

  const known = resolveOpenOcdFaultSnapshotCapability({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: TARGET_PROFILE_STM32U5A5,
    toolVersion: DEBUG_OPENOCD_EXPECTED_VERSION,
  });
  assert.equal(known.status, 'unverified');
  assert.equal(known.reason, 'software-interface-only');
  assert.equal(known.verification, 'software-interface-only');
  assert.equal(known.transport, 'generic-reg');
  assert.deepEqual(known.registers, U5_FAULT_REGISTERS);
  assert.equal(known.version, DEBUG_OPENOCD_EXPECTED_VERSION);

  for (const [version, profile, targetChip] of [
    ['v0.12.0', DEBUG_OPENOCD_PROFILE_SWD, TARGET_PROFILE_STM32U5A5],
    [DEBUG_OPENOCD_EXPECTED_VERSION, DEBUG_OPENOCD_PROFILE_SWD, 'stm32f4x'],
    [DEBUG_OPENOCD_EXPECTED_VERSION, DEBUG_OPENOCD_PROFILE_ESP32_JTAG, TARGET_PROFILE_ESP32S3],
  ]) {
    const allowed = resolveOpenOcdFaultSnapshotCapability({ profile, targetChip, toolVersion: version });
    assert.equal(allowed.status, 'unverified', `${profile}/${targetChip}/${version} 允许版本必须为 unverified`);
    assert.equal(allowed.reason, 'software-interface-only');
  }
  const f4Resolved = resolveOpenOcdFaultSnapshotCapability({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: 'stm32f4x',
    toolVersion: DEBUG_OPENOCD_EXPECTED_VERSION,
  });
  assert.deepEqual(f4Resolved.registers, M4_FAULT_REGISTERS);
  const espResolved = resolveOpenOcdFaultSnapshotCapability({
    profile: DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
    targetChip: TARGET_PROFILE_ESP32S3,
    toolVersion: DEBUG_OPENOCD_EXPECTED_VERSION,
  });
  assert.deepEqual(espResolved.registers, ['epc1', 'exccause', 'excvaddr']);

  const byProfile = resolveOpenOcdFaultSnapshotCapability({
    targetProfile: STM32U5A5_TARGET_PROFILE,
    toolVersion: DEBUG_OPENOCD_EXPECTED_VERSION,
  });
  assert.equal(byProfile.status, 'unverified');
  assert.equal(byProfile.targetProfileRef, TARGET_PROFILE_STM32U5A5);

  const unsupportedVersion = resolveOpenOcdFaultSnapshotCapability({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: TARGET_PROFILE_STM32U5A5,
    toolVersion: 'v9.9.9-fake',
  });
  assert.equal(unsupportedVersion.status, 'unsupported');
  assert.equal(unsupportedVersion.reason, 'openocd-version-unsupported');
  assert.equal(unsupportedVersion.verification, 'none');

  const unsupportedTarget = resolveOpenOcdFaultSnapshotCapability({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: 'unknown-chip',
    toolVersion: DEBUG_OPENOCD_EXPECTED_VERSION,
  });
  assert.equal(unsupportedTarget.status, 'unsupported');
  assert.equal(unsupportedTarget.reason, 'fault-registers-unavailable');

  for (const toolVersion of [null, undefined, '', '   ']) {
    const unobserved = resolveOpenOcdFaultSnapshotCapability({
      profile: DEBUG_OPENOCD_PROFILE_SWD,
      targetChip: TARGET_PROFILE_STM32U5A5,
      toolVersion,
    });
    assert.equal(unobserved.status, 'unsupported', `toolVersion=${JSON.stringify(toolVersion)}`);
    assert.equal(unobserved.reason, 'tool-version-not-observed');
    assert.equal(unobserved.verification, 'none');
  }

  const missingProfile = resolveOpenOcdFaultSnapshotCapability({});
  assert.equal(missingProfile.status, 'unsupported');
  assert.equal(missingProfile.reason, 'profile-unsupported');
  assert.equal(missingProfile.profile, null);
  assert.deepEqual(missingProfile.registers, []);
  assert.deepEqual(missingProfile.versions, {});
  assert.equal(missingProfile.verification, 'none');

  const unknownProfile = resolveOpenOcdFaultSnapshotCapability({
    profile: 'unknown-profile',
    targetChip: TARGET_PROFILE_STM32U5A5,
    toolVersion: DEBUG_OPENOCD_EXPECTED_VERSION,
  });
  assert.equal(unknownProfile.status, 'unsupported');
  assert.equal(unknownProfile.reason, 'profile-unsupported');
  assert.equal(unknownProfile.profile, 'unknown-profile');
  assert.deepEqual(unknownProfile.registers, []);

  const unknownTargetProfile = resolveOpenOcdFaultSnapshotCapability({
    targetProfile: 'unknown-target-profile',
    toolVersion: DEBUG_OPENOCD_EXPECTED_VERSION,
  });
  assert.equal(unknownTargetProfile.status, 'unsupported');
  assert.equal(unknownTargetProfile.reason, 'profile-unsupported');
  assert.deepEqual(unknownTargetProfile.registers, []);
});

test('item 336 P2: 假进程 fault 读取成功仍标 unverified，能力表不表述为真实完整诊断', async (t) => {
  const ctx = await openU5Service(t);
  const capabilities = await ctx.call('debug.session', {
    action: 'capabilities', devSessionId: ctx.sessionId,
  });
  assert.equal(capabilities.ok, true, JSON.stringify(capabilities));
  assert.deepEqual(capabilities.value.cores[0].faultRegisters, U5_FAULT_REGISTERS);
  assert.equal(capabilities.value.cores[0].faultSnapshot.status, 'unverified');
  assert.equal(capabilities.value.cores[0].faultSnapshot.reason, 'software-interface-only');
  assert.equal(capabilities.value.cores[0].faultSnapshot.transport, 'generic-reg');
  assert.equal(capabilities.value.cores[0].faultSnapshot.version, DEBUG_OPENOCD_EXPECTED_VERSION);
  assert.match(capabilities.value.cores[0].faultSnapshot.note, /fake-process/i);

  const live = await ctx.call('debug.inspect', {
    action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
    items: [{ kind: 'fault' }],
  });
  assert.equal(live.ok, true, JSON.stringify(live));
  assert.equal(live.value.items[0].status, 'ok', JSON.stringify(live.value.items[0]));
  assert.equal(live.value.items[0].allRequestedRegistersRead, true);
  assert.deepEqual(Object.keys(live.value.items[0].values), U5_FAULT_REGISTERS);
  assert.deepEqual(live.value.items[0].values, U5_FAULT_VALUES);
  assert.equal(live.value.items[0].capability.status, 'unverified');
  assert.equal(live.value.items[0].capability.reason, 'software-interface-only');

  const captured = await ctx.call('debug.control', {
    action: 'capture', devSessionId: ctx.sessionId, generation: ctx.generation,
    requestId: 'item336-cap-ok', include: [{ kind: 'fault', required: true }],
  });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.equal(captured.value.faultSnapshot.status, 'ok');
  assert.deepEqual(captured.value.faultSnapshot.values, U5_FAULT_VALUES);
  assert.equal(captured.value.faultSnapshot.capability.status, 'unverified');
  assert.equal(captured.value.faultSnapshot.capability.reason, 'software-interface-only');

  const snapshot = await ctx.call('debug.inspect', {
    action: 'read', snapshotId: captured.value.snapshotId, items: [{ kind: 'fault' }],
  });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  assert.equal(snapshot.value.items[0].status, 'ok', JSON.stringify(snapshot.value.items[0]));
  assert.deepEqual(snapshot.value.items[0].values, U5_FAULT_VALUES);
  assert.equal(snapshot.value.items[0].capability.status, 'unverified');
  await ctx.close();
});

test('item 336 P2: 缺 fault 寄存器名返回逐项结构化诊断而非完整快照', async (t) => {
  const ctx = await openU5Service(t, { mode: 'fault-missing-reg' });
  const live = await ctx.call('debug.inspect', {
    action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
    items: [{ kind: 'fault' }],
  });
  assert.equal(live.ok, true, JSON.stringify(live));
  assert.equal(live.value.partial, true);
  assert.equal(live.value.captureStatus, 'partial');
  assert.equal(live.value.warning, 'fault-snapshot-partial');
  const item = live.value.items[0];
  assert.equal(item.status, 'partial', JSON.stringify(item));
  assert.equal(item.allRequestedRegistersRead, false);
  assert.deepEqual(item.missing, ['cfsr']);
  assert.equal(Object.hasOwn(item.values, 'cfsr'), false);
  assert.equal(Object.hasOwn(item.values, 'hfsr'), true);
  assert.deepEqual(item.values, expectedFaultValuesExcept('cfsr'));
  assert.equal(item.diagnostics.length, 1);
  assert.equal(item.diagnostics[0].register, 'cfsr');
  assert.equal(item.diagnostics[0].reason, 'register-missing');
  assert.match(item.diagnostics[0].detail, /invalid register cfsr/i);
  assert.equal(item.capability.status, 'unverified');
  assert.equal(live.value.summary.partial, 1);

  const captured = await ctx.call('debug.control', {
    action: 'capture', devSessionId: ctx.sessionId, generation: ctx.generation,
    requestId: 'item336-cap-missing', include: [{ kind: 'fault', required: true }],
  });
  assert.equal(captured.ok, false, JSON.stringify(captured));
  assert.equal(captured.captureStatus, 'partial');
  assert.equal(captured.completeness, 'partial');
  assert.equal(captured.faultSnapshot.status, 'partial');
  assert.equal(captured.faultSnapshot.allRequestedRegistersRead, false);
  assert.deepEqual(captured.faultSnapshot.missing, ['cfsr']);
  assert.deepEqual(captured.faultSnapshot.values, expectedFaultValuesExcept('cfsr'));
  assert.equal(captured.faultSnapshot.diagnostics[0].reason, 'register-missing');
  assert.match(captured.faultSnapshot.diagnostics[0].detail, /invalid register cfsr/i);
  assert.equal(captured.faultSnapshot.capability.status, 'unverified');

  assert.equal(typeof captured.snapshotId, 'string');
  const snapshot = await ctx.call('debug.inspect', {
    action: 'read', snapshotId: captured.snapshotId, items: [{ kind: 'fault' }],
  });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  assert.equal(snapshot.value.completeness, 'partial');
  assert.equal(snapshot.value.items[0].status, 'partial', JSON.stringify(snapshot.value.items[0]));
  assert.deepEqual(snapshot.value.items[0].missing, ['cfsr']);
  assert.deepEqual(snapshot.value.items[0].values, expectedFaultValuesExcept('cfsr'));
  assert.equal(snapshot.value.items[0].diagnostics[0].reason, 'register-missing');
  assert.match(snapshot.value.items[0].diagnostics[0].detail, /invalid register cfsr/i);
  assert.equal(snapshot.value.items[0].allRequestedRegistersRead, false);
  await ctx.close();
});

test('item 336 P2: 部分 fault 读取失败/畸形在 live/capture/snapshot 返回一致结构化诊断', async (t) => {
  for (const [mode, register, reason, detailPattern] of [
    ['fault-partial', 'hfsr', 'tcl-command-failed', /Failed to read register hfsr/i],
    ['fault-malformed', 'bfar', 'register-malformed', /malformed register value: not-a-register-value/i],
  ]) {
    const ctx = await openU5Service(t, { mode });
    const expectedValues = expectedFaultValuesExcept(register);
    const live = await ctx.call('debug.inspect', {
      action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
      items: [{ kind: 'fault' }],
    });
    assert.equal(live.ok, true, `${mode}: ${JSON.stringify(live)}`);
    assert.equal(live.value.partial, true, mode);
    assert.equal(live.value.captureStatus, 'partial', mode);
    assert.equal(live.value.warning, 'fault-snapshot-partial', mode);
    const item = live.value.items[0];
    assert.equal(item.status, 'partial', `${mode}: ${JSON.stringify(item)}`);
    assert.deepEqual(item.missing, [register], mode);
    assert.deepEqual(item.values, expectedValues, mode);
    assert.equal(item.diagnostics.length, 1, mode);
    assert.equal(item.diagnostics[0].register, register, mode);
    assert.equal(item.diagnostics[0].reason, reason, `${mode}: ${JSON.stringify(item.diagnostics)}`);
    assert.match(item.diagnostics[0].detail, detailPattern, mode);
    assert.equal(item.capability.status, 'unverified', mode);

    const captured = await ctx.call('debug.control', {
      action: 'capture', devSessionId: ctx.sessionId, generation: ctx.generation,
      requestId: `item336-cap-${mode}`, include: [{ kind: 'fault', required: true }],
    });
    assert.equal(captured.ok, false, `${mode}: ${JSON.stringify(captured)}`);
    assert.equal(captured.captureStatus, 'partial', mode);
    assert.equal(captured.completeness, 'partial', mode);
    assert.equal(captured.faultSnapshot.status, 'partial', mode);
    assert.equal(captured.faultSnapshot.allRequestedRegistersRead, false, mode);
    assert.deepEqual(captured.faultSnapshot.missing, [register], mode);
    assert.deepEqual(captured.faultSnapshot.values, expectedValues, mode);
    assert.equal(captured.faultSnapshot.diagnostics[0].register, register, mode);
    assert.equal(captured.faultSnapshot.diagnostics[0].reason, reason,
      `${mode}: ${JSON.stringify(captured.faultSnapshot.diagnostics)}`);
    assert.match(captured.faultSnapshot.diagnostics[0].detail, detailPattern, mode);
    assert.equal(captured.faultSnapshot.capability.status, 'unverified', mode);
    assert.equal(typeof captured.snapshotId, 'string', mode);

    const snapshot = await ctx.call('debug.inspect', {
      action: 'read', snapshotId: captured.snapshotId, items: [{ kind: 'fault' }],
    });
    assert.equal(snapshot.ok, true, `${mode}: ${JSON.stringify(snapshot)}`);
    assert.equal(snapshot.value.completeness, 'partial', mode);
    const snapItem = snapshot.value.items[0];
    assert.equal(snapItem.status, 'partial', `${mode}: ${JSON.stringify(snapItem)}`);
    assert.deepEqual(snapItem.missing, [register], mode);
    assert.deepEqual(snapItem.values, expectedValues, mode);
    assert.equal(snapItem.diagnostics.length, 1, mode);
    assert.equal(snapItem.diagnostics[0].register, register, mode);
    assert.equal(snapItem.diagnostics[0].reason, reason, `${mode}: ${JSON.stringify(snapItem.diagnostics)}`);
    assert.match(snapItem.diagnostics[0].detail, detailPattern, mode);
    assert.equal(snapItem.allRequestedRegistersRead, false, mode);
    await ctx.close();
  }
});

test('item 336 P2: 全部 fault 寄存器缺失时 live 顶层与 item 一致为 not_captured，capture 失败不生成 snapshot', async (t) => {
  const ctx = await openU5Service(t, { mode: 'fault-all-missing' });
  const live = await ctx.call('debug.inspect', {
    action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
    items: [{ kind: 'fault' }],
  });
  assert.equal(live.ok, true, JSON.stringify(live));
  assert.equal(live.value.partial, false);
  assert.equal(live.value.captureStatus, 'not_captured');
  assert.equal(live.value.warning, 'fault-snapshot-not-captured');
  assert.equal(live.value.summary.notCaptured, 1);
  assert.equal(live.value.summary.partial, 0);
  assert.equal(live.value.summary.ok, 0);
  const item = live.value.items[0];
  assert.equal(item.status, 'not_captured', JSON.stringify(item));
  assert.equal(item.allRequestedRegistersRead, false);
  assert.deepEqual(item.values, {});
  assert.deepEqual(item.missing, U5_FAULT_REGISTERS);
  assert.equal(item.diagnostics.length, U5_FAULT_REGISTERS.length);
  for (const diagnostic of item.diagnostics) {
    assert.equal(diagnostic.reason, 'register-missing');
    assert.match(diagnostic.detail, new RegExp(`invalid register ${diagnostic.register}`, 'i'));
  }
  assert.equal(item.capability.status, 'unverified');

  const captured = await ctx.call('debug.control', {
    action: 'capture', devSessionId: ctx.sessionId, generation: ctx.generation,
    requestId: 'item336-cap-all-missing', include: [{ kind: 'fault', required: true }],
  });
  assert.equal(captured.ok, false, JSON.stringify(captured));
  assert.equal(captured.captureStatus, 'failed');
  assert.equal(captured.completeness, 'failed');
  assert.equal(captured.snapshotId, null);
  assert.equal(captured.faultSnapshot.status, 'not_captured');
  assert.equal(captured.faultSnapshot.allRequestedRegistersRead, false);
  assert.deepEqual(captured.faultSnapshot.values, {});
  assert.deepEqual(captured.faultSnapshot.missing, U5_FAULT_REGISTERS);
  assert.equal(captured.faultSnapshot.diagnostics.length, U5_FAULT_REGISTERS.length);
  assert.equal(captured.faultSnapshot.diagnostics[0].reason, 'register-missing');
  assert.equal(captured.faultSnapshot.capability.status, 'unverified');
  await ctx.close();
});

test('item 336 P2: 非 fault 寄存器失败不得被吞成 ok:true partial', async (t) => {
  for (const mode of ['fault-nonfault-reg-fail', 'fault-partial-mixed']) {
    const ctx = await openU5Service(t, { mode });
    const live = await ctx.call('debug.inspect', {
      action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
      items: [{ kind: 'fault' }, { kind: 'registers', names: ['pc'] }],
    });
    assert.equal(live.ok, false, `${mode}: ${JSON.stringify(live)}`);
    assert.equal(live.error.details.reason, 'register-missing', mode);
    assert.ok(Array.isArray(live.error.details.capture?.missing), mode);
    assert.ok(live.error.details.capture.missing.some((entry) => entry.kind === 'register' && entry.name === 'pc'),
      `${mode}: ${JSON.stringify(live.error.details.capture?.missing)}`);
    if (mode === 'fault-nonfault-reg-fail') {
      assert.equal(live.error.details.register, 'pc', mode);
      assert.equal(live.error.details.command, 'reg pc', mode);
    }
    await ctx.close();
  }
});

test('item 336 P2: fault 与普通 registers 同名重叠失败时必须保留原失败信封（ADV-001）', async (t) => {
  const allFaultNames = [...U5_FAULT_REGISTERS];
  const cases = [
    {
      label: '完全重叠：普通 registers 仅请求 hfsr',
      mode: 'fault-partial',
      items: [{ kind: 'fault' }, { kind: 'registers', names: ['hfsr'] }],
      missing: ['hfsr'],
      reason: 'tcl-command-failed',
      register: 'hfsr',
      command: 'reg hfsr',
    },
    {
      label: '完全重叠：普通 registers 请求全部 fault 寄存器名',
      mode: 'fault-partial',
      items: [{ kind: 'fault' }, { kind: 'registers', names: allFaultNames }],
      missing: ['hfsr'],
      reason: 'tcl-command-failed',
      register: 'hfsr',
      command: 'reg hfsr',
    },
    {
      label: '部分重叠：普通 registers 含 hfsr 与 pc',
      mode: 'fault-partial',
      items: [{ kind: 'fault' }, { kind: 'registers', names: ['hfsr', 'pc'] }],
      missing: ['hfsr'],
      reason: 'tcl-command-failed',
      register: 'hfsr',
      command: 'reg hfsr',
    },
    {
      label: '多缺失：重叠 hfsr 与 fault 独有的 bfar 同时失败',
      mode: 'fault-partial-multi',
      items: [{ kind: 'fault' }, { kind: 'registers', names: ['hfsr', 'pc'] }],
      missing: ['hfsr', 'bfar'],
      reason: 'tcl-command-failed',
      register: 'hfsr',
      command: 'reg hfsr',
    },
    {
      label: '多缺失：首个缺失 cfsr 为 fault 独有，后序 hfsr 与普通 registers 重叠',
      mode: 'fault-partial-overlap-last',
      items: [{ kind: 'fault' }, { kind: 'registers', names: ['hfsr', 'pc'] }],
      missing: ['cfsr', 'hfsr'],
      reason: 'tcl-command-failed',
      register: 'cfsr',
      command: 'reg cfsr',
    },
    {
      label: '多缺失：全部 fault 缺失且普通 registers 重叠 hfsr',
      mode: 'fault-all-missing',
      items: [{ kind: 'fault' }, { kind: 'registers', names: ['hfsr'] }],
      missing: allFaultNames,
      reason: 'register-missing',
      register: 'cfsr',
      command: 'reg cfsr',
    },
  ];
  for (const testCase of cases) {
    const ctx = await openU5Service(t, { mode: testCase.mode });
    const live = await ctx.call('debug.inspect', {
      action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
      items: testCase.items,
    });
    assert.equal(live.ok, false, `${testCase.label}: ${JSON.stringify(live)}`);
    assert.equal(live.partial, undefined, testCase.label);
    assert.equal(live.captureStatus, undefined, testCase.label);
    assert.equal(live.error.code, 'state_unknown', `${testCase.label}: ${JSON.stringify(live.error)}`);
    assert.equal(live.error.details.reason, testCase.reason, testCase.label);
    if (testCase.reason === 'register-missing') {
      assert.equal(live.error.details.register, testCase.register, testCase.label);
    } else {
      assert.equal(Object.hasOwn(live.error.details, 'register'), false, testCase.label);
    }
    assert.equal(live.error.details.command, testCase.command, testCase.label);
    const missing = live.error.details.capture?.missing;
    assert.ok(Array.isArray(missing), `${testCase.label}: ${JSON.stringify(live.error.details)}`);
    assert.deepEqual(missing.filter((entry) => entry.kind === 'register').map((entry) => entry.name), testCase.missing, testCase.label);
    assert.equal(Object.hasOwn(live.error.details.capture.registers, testCase.register), false, testCase.label);
    await ctx.close();
  }
});

test('item 336 P2: 仅 fault 请求缺项或普通寄存器读到值时可保持结构化 partial/not_captured', async (t) => {
  const faultOnlyMulti = await openU5Service(t, { mode: 'fault-partial-multi' });
  const multi = await faultOnlyMulti.call('debug.inspect', {
    action: 'read', devSessionId: faultOnlyMulti.sessionId, generation: faultOnlyMulti.generation,
    items: [{ kind: 'fault' }],
  });
  assert.equal(multi.ok, true, JSON.stringify(multi));
  assert.equal(multi.value.partial, true);
  assert.equal(multi.value.captureStatus, 'partial');
  assert.equal(multi.value.warning, 'fault-snapshot-partial');
  assert.equal(multi.value.items[0].status, 'partial');
  assert.deepEqual(multi.value.items[0].missing, ['hfsr', 'bfar']);
  assert.deepEqual(multi.value.items[0].values, expectedFaultValuesExcept('hfsr', 'bfar'));
  assert.deepEqual(multi.value.items[0].diagnostics.map((entry) => entry.register), ['hfsr', 'bfar']);
  await faultOnlyMulti.close();

  const overlapRead = await openU5Service(t, { mode: 'fault-partial' });
  const live = await overlapRead.call('debug.inspect', {
    action: 'read', devSessionId: overlapRead.sessionId, generation: overlapRead.generation,
    items: [{ kind: 'fault' }, { kind: 'registers', names: ['cfsr', 'pc'] }],
  });
  assert.equal(live.ok, true, JSON.stringify(live));
  assert.equal(live.value.partial, true);
  assert.equal(live.value.captureStatus, 'partial');
  assert.equal(live.value.items[0].status, 'partial');
  assert.deepEqual(live.value.items[0].missing, ['hfsr']);
  assert.equal(live.value.items[1].status, 'ok', JSON.stringify(live.value.items[1]));
  assert.deepEqual(live.value.items[1].values, { cfsr: '0x00000000', pc: '0x08000000' });
  await overlapRead.close();

  const allMissing = await openU5Service(t, { mode: 'fault-all-missing' });
  const notCaptured = await allMissing.call('debug.inspect', {
    action: 'read', devSessionId: allMissing.sessionId, generation: allMissing.generation,
    items: [{ kind: 'fault' }, { kind: 'registers', names: ['pc'] }],
  });
  assert.equal(notCaptured.ok, true, JSON.stringify(notCaptured));
  assert.equal(notCaptured.value.partial, false);
  assert.equal(notCaptured.value.captureStatus, 'not_captured');
  assert.equal(notCaptured.value.warning, 'fault-snapshot-not-captured');
  assert.equal(notCaptured.value.items[0].status, 'not_captured');
  assert.deepEqual(notCaptured.value.items[0].missing, U5_FAULT_REGISTERS);
  assert.equal(notCaptured.value.items[1].status, 'ok', JSON.stringify(notCaptured.value.items[1]));
  assert.deepEqual(notCaptured.value.items[1].values, { pc: '0x08000000' });
  await allMissing.close();
});

test('item 336 P2: target-not-examined 优先于 register-missing 且不进入 fault partial', async (t) => {
  const ctx = await openU5Service(t, { mode: 'fault-target-not-examined' });
  const live = await ctx.call('debug.inspect', {
    action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
    items: [{ kind: 'fault' }],
  });
  assert.equal(live.ok, false, JSON.stringify(live));
  assert.equal(live.error.code, 'disconnected', JSON.stringify(live.error));
  assert.equal(live.error.details.reason, 'target-not-examined');
  assert.equal(Object.hasOwn(live.error.details, 'register'), false);
  await ctx.close();
});

test('item 336 P3: Tcl 权限/超时/语法错误不得误归类为 register-missing', async (t) => {
  for (const [mode, pattern] of [
    ['fault-permission', /permission denied reading register hfsr; device not found/i],
    ['fault-timeout', /timeout while reading register hfsr; target not found/i],
    ['fault-syntax', /syntax error in register command; target not found/i],
  ]) {
    const ctx = await openU5Service(t, { mode });
    const live = await ctx.call('debug.inspect', {
      action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
      items: [{ kind: 'fault' }],
    });
    assert.equal(live.ok, true, `${mode}: ${JSON.stringify(live)}`);
    assert.equal(live.value.partial, true, mode);
    const item = live.value.items[0];
    assert.equal(item.status, 'partial', `${mode}: ${JSON.stringify(item)}`);
    assert.deepEqual(item.missing, ['hfsr'], mode);
    assert.equal(item.diagnostics.length, 1, mode);
    assert.equal(item.diagnostics[0].register, 'hfsr', mode);
    assert.equal(item.diagnostics[0].reason, 'tcl-command-failed',
      `${mode}: ${JSON.stringify(item.diagnostics)}`);
    assert.match(item.diagnostics[0].detail, pattern, mode);
    await ctx.close();
  }
});

test('item 336 P3: fault detail 规范化路径、控制字符与空白，capture/snapshot 保持一致', async (t) => {
  const ctx = await openU5Service(t, { mode: 'fault-partial-noisy' });
  const expectedDetail = 'Failed to read register hfsr at <path> and <path> boom end';
  const live = await ctx.call('debug.inspect', {
    action: 'read', devSessionId: ctx.sessionId, generation: ctx.generation,
    items: [{ kind: 'fault' }],
  });
  assert.equal(live.ok, true, JSON.stringify(live));
  const diagnostic = live.value.items[0].diagnostics[0];
  assert.equal(diagnostic.register, 'hfsr');
  assert.equal(diagnostic.reason, 'tcl-command-failed');
  assert.equal(diagnostic.detail, expectedDetail);
  assert.doesNotMatch(diagnostic.detail, /[\u0000-\u001f\u007f-\u009f]/);
  assert.doesNotMatch(diagnostic.detail, /\s{2,}/);
  assert.equal(diagnostic.detail.includes('C:\\'), false);
  assert.equal(diagnostic.detail.includes('/home/'), false);
  assert.ok(diagnostic.detail.length <= 256);

  const captured = await ctx.call('debug.control', {
    action: 'capture', devSessionId: ctx.sessionId, generation: ctx.generation,
    requestId: 'item336-cap-noisy', include: [{ kind: 'fault', required: true }],
  });
  assert.equal(captured.ok, false, JSON.stringify(captured));
  assert.equal(captured.captureStatus, 'partial');
  assert.equal(captured.faultSnapshot.diagnostics[0].detail, expectedDetail);
  assert.equal(typeof captured.snapshotId, 'string');
  const snapshot = await ctx.call('debug.inspect', {
    action: 'read', snapshotId: captured.snapshotId, items: [{ kind: 'fault' }],
  });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  assert.equal(snapshot.value.items[0].diagnostics[0].detail, expectedDetail);
  await ctx.close();
});

test('item 336 P2: 假进程不支持的 OpenOCD 版本结构化拒绝并标记 fault 能力 unsupported', async () => {
  const unsupported = makeU5Adapter({ env: { FAKE_OPENOCD_VERSION: 'v9.9.9-fake' } });
  const failed = await unsupported.request({ method: 'open', operationId: 'item336-version-open' });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.error.code, 'device/unsupported');
  assert.equal(failed.error.details.reason, 'tool-version-mismatch');
  assert.equal(failed.error.details.actual, 'v9.9.9-fake');
  assert.equal(failed.error.details.faultSnapshotCapability.status, 'unsupported');
  assert.equal(failed.error.details.faultSnapshotCapability.reason, 'openocd-version-unsupported');
  assert.equal(failed.error.details.faultSnapshotCapability.version, 'v9.9.9-fake');
  assert.match(failed.error.details.faultSnapshotCapability.note, /fake-process/i);
  await unsupported.close();

  const allowedAlternate = makeU5Adapter({ env: { FAKE_OPENOCD_VERSION: 'v0.12.0' } });
  const opened = await allowedAlternate.request({ method: 'open', operationId: 'item336-version-open-allowed' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.toolVersion, 'v0.12.0');
  assert.equal(opened.value.faultSnapshotCapability.status, 'unverified');
  assert.equal(opened.value.faultSnapshotCapability.reason, 'software-interface-only');
  assert.equal(allowedAlternate.diagnostics().faultSnapshotCapability.status, 'unverified');
  await allowedAlternate.close();
});
