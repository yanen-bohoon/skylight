import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STM32U5A5_TARGET_PROFILE,
  TARGET_PROFILE_STM32U5A5,
} from '../host/target-profile-registry.js';
import { CMSIS_DAP_V2_PROBE_PROFILE } from '../host/probe-registry.js';
import {
  DEBUG_OPENOCD_CAPABILITY_MATRIX,
  DEBUG_OPENOCD_EXPECTED_VERSION,
  DEBUG_OPENOCD_FAULT_SNAPSHOT_STATUSES,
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

  const unobserved = resolveOpenOcdFaultSnapshotCapability({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetChip: TARGET_PROFILE_STM32U5A5,
    toolVersion: null,
  });
  assert.equal(unobserved.status, 'unverified');
  assert.equal(unobserved.reason, 'tool-version-not-observed');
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
  assert.equal(live.value.items[0].capability.status, 'unverified');
  assert.equal(live.value.items[0].capability.reason, 'software-interface-only');

  const captured = await ctx.call('debug.control', {
    action: 'capture', devSessionId: ctx.sessionId, generation: ctx.generation,
    requestId: 'item336-cap-ok', include: [{ kind: 'fault', required: true }],
  });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.equal(captured.value.faultSnapshot.status, 'ok');
  assert.equal(captured.value.faultSnapshot.capability.status, 'unverified');
  assert.equal(captured.value.faultSnapshot.capability.reason, 'software-interface-only');

  const snapshot = await ctx.call('debug.inspect', {
    action: 'read', snapshotId: captured.value.snapshotId, items: [{ kind: 'fault' }],
  });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  assert.equal(snapshot.value.items[0].status, 'ok', JSON.stringify(snapshot.value.items[0]));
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
  assert.equal(item.diagnostics.length, 1);
  assert.equal(item.diagnostics[0].register, 'cfsr');
  assert.equal(item.diagnostics[0].reason, 'register-missing');
  assert.match(item.diagnostics[0].detail, /invalid register cfsr/i);
  assert.equal(item.capability.status, 'unverified');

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
  assert.equal(captured.faultSnapshot.diagnostics[0].reason, 'register-missing');
  assert.equal(captured.faultSnapshot.capability.status, 'unverified');

  assert.equal(typeof captured.snapshotId, 'string');
  const snapshot = await ctx.call('debug.inspect', {
    action: 'read', snapshotId: captured.snapshotId, items: [{ kind: 'fault' }],
  });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  assert.equal(snapshot.value.completeness, 'partial');
  assert.equal(snapshot.value.items[0].status, 'partial', JSON.stringify(snapshot.value.items[0]));
  assert.deepEqual(snapshot.value.items[0].missing, ['cfsr']);
  assert.equal(snapshot.value.items[0].diagnostics[0].reason, 'register-missing');
  assert.equal(snapshot.value.items[0].allRequestedRegistersRead, false);
  await ctx.close();
});

test('item 336 P2: 部分 fault 读取失败/畸形返回结构化诊断，不冒充完整读取', async (t) => {
  for (const [mode, register, reason] of [
    ['fault-partial', 'hfsr', 'tcl-command-failed'],
    ['fault-malformed', 'bfar', 'register-malformed'],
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
    assert.deepEqual(item.missing, [register], mode);
    assert.equal(item.diagnostics.length, 1, mode);
    assert.equal(item.diagnostics[0].register, register, mode);
    assert.equal(item.diagnostics[0].reason, reason, `${mode}: ${JSON.stringify(item.diagnostics)}`);
    assert.equal(item.capability.status, 'unverified', mode);
    assert.equal(Object.keys(item.values).length, U5_FAULT_REGISTERS.length - 1, mode);
    await ctx.close();
  }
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
