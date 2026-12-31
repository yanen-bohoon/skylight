/**
 * item 209：Windows 复合设备父节点解析真实 MAC 的离线回归。
 *
 * 夹具 `test/fixtures/windows-pnp-probe.json` 来自本机 COM20 实机脱敏原始输出：
 * - SerialPort.list() 的 MI_00 接口实例片段 `7&1B84EADD&0&0000`；
 * - PnP 查询得到的共同父节点与同父 MI_00/MI_02 BusRelations（父 MAC/容器 GUID 已脱敏）。
 *
 * 不打开真实串口、不启动真实 OpenOCD；PnP 查询层用替身注入，正例 open 走仓库假
 * OpenOCD 子进程（真子进程 + 真 TCP，不接板）。负例全部断言零适配器/零设备操作。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import {
  WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE,
  WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS,
  WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS,
  WINDOWS_PNP_QUERY_TIMEOUT_ENV,
  parseWindowsPnpJson,
  queryWindowsPnp,
  resolveWindowsPnpQueryTimeoutMs,
  resolveWindowsProbePlan,
} from '../host/debug-probe-pnp.js';
import { PhysicalPortLock, physicalPortResourceKeys } from '../host/physical-port-lock.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { actionHarness } from './action-harness.mjs';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/windows-pnp-probe.json', import.meta.url));
const FAKE_OPENOCD = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
const FIXTURE_PORTS = JSON.parse(fixture.serialPortListRaw);
const FIXTURE_RECORDS = parseWindowsPnpJson(fixture.pnpQueryStdout);
const MAC = fixture.mac;
const PROJECT = 'project-a';
const PROJECT_B = 'project-b';
const T0 = 1_760_000_000_000;
const SERIAL_INTERFACE_ID = 'USB\\VID_303A&PID_1001&MI_00\\7&1B84EADD&0&0000';
const JTAG_INTERFACE_ID = 'USB\\VID_303A&PID_1001&MI_02\\7&1B84EADD&0&0002';
const PARENT_ID = `USB\\VID_303A&PID_1001\\${MAC}`;
const CONTAINER_ID = '{11111111-2222-4333-8444-555555555555}';
const REAL_PNP_TIMING_ENV = 'SKYLIGHT_RUN_REAL_PNP_TIMING';

const clone = (value) => JSON.parse(JSON.stringify(value));
const withDevSessionId = (params) => {
  if (!Object.hasOwn(params, 'sessionId') || Object.hasOwn(params, 'devSessionId')) return params;
  const { sessionId, ...rest } = params;
  return { ...rest, devSessionId: sessionId };
};

function makeRecord({
  interfaceId = SERIAL_INTERFACE_ID,
  serialInterfaceId = SERIAL_INTERFACE_ID,
  jtagInterfaceId = JTAG_INTERFACE_ID,
  parentMac = MAC,
  parentId = `USB\\VID_303A&PID_1001\\${parentMac}`,
  parentField = parentId,
  reportedInstanceId = interfaceId,
  containerId = CONTAINER_ID,
  parentContainerId = containerId,
  busRelations = [serialInterfaceId, jtagInterfaceId],
  exists = true,
} = {}) {
  const record = {
    instanceId: interfaceId,
    exists,
  };
  if (!exists) return record;
  return {
    ...record,
    reportedInstanceId,
    parent: parentField,
    containerId,
    busReportedDeviceDesc: 'USB JTAG/serial debug unit',
    hardwareIds: ['USB\\VID_303A&PID_1001&REV_0101&MI_00', 'USB\\VID_303A&PID_1001&MI_00'],
    locationInfo: '0001.0000.0000.012.000.000.000.000.000',
    parentInfo: {
      instanceId: parentId,
      parent: 'USB\\ROOT_HUB30\\5&00000001&0&0',
      containerId: parentContainerId,
      busRelations,
      hardwareIds: ['USB\\VID_303A&PID_1001&REV_0101', 'USB\\VID_303A&PID_1001'],
      busReportedDeviceDesc: 'USB JTAG/serial debug unit',
    },
  };
}

function makePort(overrides = {}) {
  return {
    path: 'COM20',
    manufacturer: 'Microsoft',
    serialNumber: '7&1B84EADD&0&0000',
    pnpId: SERIAL_INTERFACE_ID,
    locationId: '0001.0000.0000.012.000.000.000.000.000',
    friendlyName: 'USB 串行设备 (COM20)',
    vendorId: '303A',
    productId: '1001',
    ...overrides,
  };
}

const openParams = (requestId, overrides = {}) => ({
  action: 'open',
  requestId,
  deviceRef: `esp32s3:${MAC}`,
  probeRef: 'usb-serial:COM20',
  profileRef: 'esp32s3',
  ...overrides,
});

const assertCleanReservation = (debugTools, label) => {
  const stats = debugTools.stats();
  assert.equal(stats.reservations, 0, `${label}: 不得残留预占`);
  assert.equal(stats.reservationStates.opening, 0, `${label}: 不得残留 opening 预占`);
  assert.equal(stats.reservationStates.unknown, 0, `${label}: 不得残留 unknown 预占`);
  assert.equal(stats.sessions, 0, `${label}: 不得创建会话`);
};

function makeHarness(t, {
  platform = 'win32',
  ports = FIXTURE_PORTS,
  pnpQuery = null,
  pnpQueryTimeoutMs = null,
  env = null,
  physicalPortLock = null,
  controlAuthorizer = null,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'skylight-win-pnp-'));
  const devices = createDeviceService({ now: () => T0 });
  const pnpCalls = [];
  const created = [];
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    ...(physicalPortLock === null ? {} : { physicalPortLock }),
    ...(pnpQueryTimeoutMs === null ? {} : { pnpQueryTimeoutMs }),
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
      ...(env ?? {}),
    },
    now: () => T0,
    platform,
    listSerialPorts: async () => (typeof ports === 'function' ? ports() : ports),
    // OS/WinUSB 边界注入：避免默认 CMSIS-DAP v2 provider 在单测中触达真实 PowerShell/WinUSB。
    readCmsisDapV2Devices: async () => [],
    pnpQuery: async (interfaceIds, queryOptions) => {
      pnpCalls.push([...interfaceIds]);
      return typeof pnpQuery === 'function' ? pnpQuery(interfaceIds, queryOptions) : clone(FIXTURE_RECORDS);
    },
    adapterFactory: (adapterOptions) => {
      created.push(adapterOptions);
      const adapter = createOpenOcdAdapter({
        command: process.execPath,
        prefixArgs: [FAKE_OPENOCD],
        scriptsDir: process.cwd(),
        env: {
          ...process.env,
          FAKE_OPENOCD_MODE: 'normal',
          FAKE_OPENOCD_MAC: adapterOptions.expectedSerial ?? MAC,
        },
        expectedSerial: adapterOptions.expectedSerial,
        adapterSerial: adapterOptions.adapterSerial,
        requestTimeoutMs: 1000,
        startupTimeoutMs: 5000,
        connectTimeoutMs: 1000,
        connectionLogSettleMs: 100,
        closeGraceMs: 300,
        killWaitMs: 2000,
      });
      return {
        request: (request) => adapter.request(request),
        close: () => adapter.close(),
        stats: () => adapter.stats(),
        output: () => adapter.output(),
        diagnostics: () => adapter.diagnostics(),
      };
    },
  });
  t.after(async () => {
    await debugTools.dispose().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  });
  const harness = actionHarness({
    services: { devices, debugTools },
    now: () => T0,
    ...(controlAuthorizer === null ? {} : { controlAuthorizer }),
  });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const callFor = (callToken, projectKey, action, params = {}) => harness.dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey, ...withDevSessionId(params) },
      client: { kind: 'mcp', pid: 1 },
    },
    { token: callToken },
  );
  const call = (action, params = {}) => callFor(token, PROJECT, action, params);
  return { debugTools, pnpCalls, created, call, callFor, harness, token };
}

test('Windows PnP: sanitized COM20 fixture resolves unique composite parent MAC and opens with adapter serial', async (t) => {
  const { pnpCalls, created, call } = makeHarness(t);
  const probes = await call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.state, 'connectable', JSON.stringify(probes.value.enumeration));
  assert.equal(probes.value.enumeration.matched, 1);
  assert.equal(probes.value.enumeration.authorized, 1);
  assert.equal(probes.value.enumeration.unrecognized, 0);
  assert.deepEqual(probes.value.enumeration.errors, []);
  assert.equal(probes.value.probes.length, 1);
  const probe = probes.value.probes[0];
  assert.equal(probe.probeRef, 'usb-serial:COM20');
  assert.equal(probe.locator, 'COM20');
  assert.equal(probe.mac, MAC);
  assert.equal(probe.serialNumber, MAC);
  assert.equal(probe.identitySource, 'windows-pnp-composite-parent-mac');
  assert.equal(probe.interfaceSerialNumber, '7&1B84EADD&0&0000');
  assert.equal(probe.pnpId, SERIAL_INTERFACE_ID);
  assert.equal(probe.parentPnpId, PARENT_ID);
  assert.equal(probe.serialInterfaceId, SERIAL_INTERFACE_ID);
  assert.equal(probe.jtagInterfaceId.toUpperCase(), JTAG_INTERFACE_ID.toUpperCase());
  assert.equal(probe.containerId, CONTAINER_ID);
  assert.equal(probe.parentContainerId, CONTAINER_ID);
  assert.deepEqual(pnpCalls, [[SERIAL_INTERFACE_ID]]);

  const open = await call('debug.session', {
    action: 'open',
    requestId: 'win-pnp-open-1',
    deviceRef: `esp32s3:${MAC}`,
    probeRef: 'usb-serial:COM20',
    profileRef: 'esp32s3',
  });
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.value.target.mac, MAC);
  assert.equal(open.value.target.endpointLocator, `usb-jtag://303A:1001/${MAC}`);
  assert.equal(created.length, 1);
  assert.equal(created[0].expectedSerial, MAC);
  assert.equal(created[0].adapterSerial, MAC);
  assert.equal(created[0].probe.probeRef, 'usb-serial:COM20');
  assert.equal(created[0].probe.rawProbe.jtagInterfaceId.toUpperCase(), JTAG_INTERFACE_ID.toUpperCase());
  assert.equal(created[0].probe.rawProbe.parentPnpId, PARENT_ID);
  const close = await call('debug.session', {
    action: 'close',
    sessionId: open.value.session.sessionId,
    generation: open.value.session.generation,
    reason: 'win-pnp-test-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(created.length, 1, 'close 不重建适配器');
});

test('Windows PnP: identity incomplete returns structured error and zero device operation', async (t) => {
  const missingInterface = makeHarness(t, {
    ports: [makePort({ pnpId: undefined })],
  });
  const missing = await missingInterface.call('debug.session', { action: 'probes' });
  assert.equal(missing.ok, true, JSON.stringify(missing));
  assert.equal(missing.value.enumeration.matched, 0);
  assert.equal(missing.value.enumeration.unrecognized, 1);
  assert.equal(missing.value.enumeration.state, 'no-probe');
  assert.equal(missing.value.enumeration.errors.length, 1);
  assert.equal(missing.value.enumeration.errors[0].code, 'probe-identity-incomplete');
  assert.equal(missing.value.enumeration.errors[0].reason, 'pnp-interface-id-missing');
  assert.deepEqual(Object.keys(missing.value.enumeration.errors[0]).sort(), ['code', 'reason']);
  assert.equal(JSON.stringify(missing).includes('COM20'), false, '未知身份错误候选不得回显定位器');
  assert.equal(missingInterface.pnpCalls.length, 0);
  const openMissing = await missingInterface.call('debug.session', {
    action: 'open',
    requestId: 'win-pnp-open-missing',
    deviceRef: `esp32s3:${MAC}`,
    probeRef: 'usb-serial:COM20',
    profileRef: 'esp32s3',
  });
  assert.equal(openMissing.ok, false);
  assert.equal(openMissing.error.code, 'permission_denied');
  assert.equal(openMissing.error.details.reason, 'probe-ref-not-found');
  assert.equal(openMissing.error.details.enumerationErrors[0].reason, 'pnp-interface-id-missing');
  assert.deepEqual(Object.keys(openMissing.error.details.enumerationErrors[0]).sort(), ['code', 'reason']);
  assert.equal(JSON.stringify(openMissing).includes('COM20'), false, 'open 未命中不得回显未确认候选定位器');
  assert.equal(missingInterface.created.length, 0);

  const badParentMac = makeHarness(t, {
    ports: [makePort()],
    pnpQuery: async () => [makeRecord({
      parentMac: 'CC:68:C7:8D:B4',
      busRelations: [SERIAL_INTERFACE_ID, JTAG_INTERFACE_ID],
    })],
  });
  const badMac = await badParentMac.call('debug.session', { action: 'probes' });
  assert.equal(badMac.ok, true, JSON.stringify(badMac));
  assert.equal(badMac.value.enumeration.matched, 0);
  assert.equal(badMac.value.enumeration.unrecognized, 1);
  assert.equal(badMac.value.enumeration.errors[0].code, 'probe-identity-incomplete');
  assert.equal(badMac.value.enumeration.errors[0].reason, 'parent-serial-not-mac');
  assert.equal(badParentMac.created.length, 0);
});

test('Windows PnP: multi-device ambiguity rejects duplicate records and duplicate MAC without guessing', async (t) => {
  const duplicateRecords = makeHarness(t, {
    pnpQuery: async () => [clone(FIXTURE_RECORDS[0]), clone(FIXTURE_RECORDS[0])],
  });
  const dup = await duplicateRecords.call('debug.session', { action: 'probes' });
  assert.equal(dup.ok, true, JSON.stringify(dup));
  assert.equal(dup.value.enumeration.matched, 0);
  assert.equal(dup.value.enumeration.unrecognized, 1);
  assert.equal(dup.value.enumeration.errors[0].code, 'probe-ambiguous');
  assert.equal(dup.value.enumeration.errors[0].reason, 'multiple-pnp-records');
  assert.equal(duplicateRecords.created.length, 0);

  const portB = makePort({
    path: 'COM21',
    serialNumber: '7&2B84EADD&0&0000',
    pnpId: 'USB\\VID_303A&PID_1001&MI_00\\7&2B84EADD&0&0000',
  });
  const recordB = makeRecord({
    interfaceId: portB.pnpId,
    serialInterfaceId: portB.pnpId,
    jtagInterfaceId: 'USB\\VID_303A&PID_1001&MI_02\\7&2B84EADD&0&0002',
    parentMac: MAC,
  });
  const duplicateMac = makeHarness(t, {
    ports: [makePort(), portB],
    pnpQuery: async () => [clone(FIXTURE_RECORDS[0]), recordB],
  });
  const sameMac = await duplicateMac.call('debug.session', { action: 'probes' });
  assert.equal(sameMac.ok, true, JSON.stringify(sameMac));
  assert.equal(sameMac.value.enumeration.matched, 0);
  assert.equal(sameMac.value.enumeration.unrecognized, 2);
  assert.equal(sameMac.value.enumeration.errors.length, 2);
  for (const error of sameMac.value.enumeration.errors) {
    assert.equal(error.code, 'probe-ambiguous');
    assert.equal(error.reason, 'duplicate-mac-identity');
  }
  const openAmbiguous = await duplicateMac.call('debug.session', {
    action: 'open',
    requestId: 'win-pnp-open-ambiguous',
    deviceRef: `esp32s3:${MAC}`,
    probeRef: 'usb-serial:COM20',
    profileRef: 'esp32s3',
  });
  assert.equal(openAmbiguous.ok, false);
  assert.equal(openAmbiguous.error.code, 'permission_denied');
  assert.equal(openAmbiguous.error.details.reason, 'probe-ref-not-found');
  assert.equal(duplicateMac.created.length, 0, '歧义候选不得构造适配器');
});

test('Windows PnP: board swap and parent mismatch are rejected before any device operation', async (t) => {
  const oldFragment = '7&0000OLD&0&0000';
  const oldInterfaceId = `USB\\VID_303A&PID_1001&MI_00\\${oldFragment}`;
  const swapped = makeHarness(t, {
    ports: [makePort({ serialNumber: oldFragment, pnpId: oldInterfaceId })],
    pnpQuery: async () => [makeRecord({
      interfaceId: oldInterfaceId,
      serialInterfaceId: SERIAL_INTERFACE_ID,
      jtagInterfaceId: JTAG_INTERFACE_ID,
    })],
  });
  const swap = await swapped.call('debug.session', { action: 'probes' });
  assert.equal(swap.ok, true, JSON.stringify(swap));
  assert.equal(swap.value.enumeration.matched, 0);
  assert.equal(swap.value.enumeration.errors[0].code, 'probe-parent-mismatch');
  assert.equal(swap.value.enumeration.errors[0].reason, 'interface-not-in-parent-bus-relations');
  assert.equal(swapped.created.length, 0);

  const containerMismatch = makeHarness(t, {
    pnpQuery: async () => [makeRecord({
      containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}',
      parentContainerId: CONTAINER_ID,
    })],
  });
  const mismatch = await containerMismatch.call('debug.session', { action: 'probes' });
  assert.equal(mismatch.ok, true, JSON.stringify(mismatch));
  assert.equal(mismatch.value.enumeration.matched, 0);
  assert.equal(mismatch.value.enumeration.errors[0].code, 'probe-parent-mismatch');
  assert.equal(mismatch.value.enumeration.errors[0].reason, 'container-id-mismatch');
  assert.equal(containerMismatch.created.length, 0);

  const staleFragment = makeHarness(t, {
    ports: [makePort({ serialNumber: '7&OTHER&0&0000' })],
  });
  const stale = await staleFragment.call('debug.session', { action: 'probes' });
  assert.equal(stale.ok, true, JSON.stringify(stale));
  assert.equal(stale.value.enumeration.matched, 0);
  assert.equal(stale.value.enumeration.errors[0].code, 'probe-parent-mismatch');
  assert.equal(stale.value.enumeration.errors[0].reason, 'interface-serial-fragment-mismatch');
  assert.equal(staleFragment.pnpCalls.length, 0, '片段不一致在查询前拒绝');
  assert.equal(staleFragment.created.length, 0);
});

test('Windows PnP: missing MI_02 JTAG or absent interface returns structured interface-missing error', async (t) => {
  const missingJtag = makeHarness(t, {
    pnpQuery: async () => [makeRecord({ busRelations: [SERIAL_INTERFACE_ID] })],
  });
  const jtag = await missingJtag.call('debug.session', { action: 'probes' });
  assert.equal(jtag.ok, true, JSON.stringify(jtag));
  assert.equal(jtag.value.enumeration.matched, 0);
  assert.equal(jtag.value.enumeration.errors[0].code, 'probe-interface-missing');
  assert.equal(jtag.value.enumeration.errors[0].reason, 'jtag-interface-missing');
  assert.equal(jtag.value.enumeration.errors[0].path, 'COM20');
  assert.equal(missingJtag.created.length, 0);

  const absent = makeHarness(t, {
    pnpQuery: async () => [makeRecord({ exists: false })],
  });
  const gone = await absent.call('debug.session', { action: 'probes' });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.equal(gone.value.enumeration.matched, 0);
  assert.equal(gone.value.enumeration.errors[0].code, 'probe-interface-missing');
  assert.equal(gone.value.enumeration.errors[0].reason, 'interface-not-present');
  assert.equal(absent.created.length, 0);
});

test('Windows PnP: two distinct ESP32-S3 composite devices enumerate uniquely with same-parent JTAG identities', async (t) => {
  const macB = 'AA:BB:CC:DD:EE:02';
  const interfaceB = 'USB\\VID_303A&PID_1001&MI_00\\7&2B84EADD&0&0000';
  const jtagB = 'USB\\VID_303A&PID_1001&MI_02\\7&2B84EADD&0&0002';
  const portB = makePort({
    path: 'COM21',
    serialNumber: '7&2B84EADD&0&0000',
    pnpId: interfaceB,
  });
  const recordB = makeRecord({
    interfaceId: interfaceB,
    serialInterfaceId: interfaceB,
    jtagInterfaceId: jtagB,
    parentMac: macB,
  });
  const { call } = makeHarness(t, {
    ports: [makePort(), portB],
    pnpQuery: async () => [clone(FIXTURE_RECORDS[0]), recordB],
  });
  const probes = await call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.state, 'connectable', JSON.stringify(probes.value.enumeration));
  assert.equal(probes.value.enumeration.matched, 2);
  assert.equal(probes.value.enumeration.authorized, 2);
  assert.equal(probes.value.enumeration.unrecognized, 0);
  const byRef = new Map(probes.value.probes.map((probe) => [probe.probeRef, probe]));
  assert.equal(byRef.get('usb-serial:COM20').mac, MAC);
  assert.equal(byRef.get('usb-serial:COM20').jtagInterfaceId.toUpperCase(), JTAG_INTERFACE_ID.toUpperCase());
  assert.equal(byRef.get('usb-serial:COM21').mac, macB);
  assert.equal(byRef.get('usb-serial:COM21').jtagInterfaceId.toUpperCase(), jtagB.toUpperCase());
  assert.equal(byRef.get('usb-serial:COM21').parentPnpId, `USB\\VID_303A&PID_1001\\${macB}`);
});

test('non-Windows enumeration is unchanged and never calls Windows PnP query', async (t) => {
  const macs = ['CC:68:C7:8D:B4:0C', 'AA:BB:CC:DD:EE:02'];
  const ports = [
    { path: 'COM11', vendorId: '303A', productId: '1001', serialNumber: macs[0] },
    { path: 'COM12', vendorId: '303A', productId: '1001', serialNumber: macs[1] },
  ];
  const linux = makeHarness(t, { platform: 'linux', ports });
  const probes = await linux.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.matched, 2);
  assert.equal(probes.value.enumeration.authorized, 2);
  assert.deepEqual(probes.value.enumeration.errors, []);
  for (const probe of probes.value.probes) {
    assert.equal(probe.identitySource, 'usb-serial-number');
    assert.equal(probe.jtagInterfaceId, undefined);
  }
  assert.equal(linux.pnpCalls.length, 0);

  const fragmentOnLinux = makeHarness(t, { platform: 'linux', ports: FIXTURE_PORTS });
  const rejected = await fragmentOnLinux.call('debug.session', { action: 'probes' });
  assert.equal(rejected.ok, true, JSON.stringify(rejected));
  assert.equal(rejected.value.enumeration.matched, 0);
  assert.equal(rejected.value.enumeration.unrecognized, 1);
  assert.equal(fragmentOnLinux.pnpCalls.length, 0, '非 Windows 不走 PnP 解析');
});

test('non-Windows enumeration and open ignore invalid Windows-only PnP timeout config on linux/darwin', async (t) => {
  const mac = 'CC:68:C7:8D:B4:0C';
  const ports = [{ path: 'COM11', vendorId: '303A', productId: '1001', serialNumber: mac }];
  const invalidConfigs = [
    { label: 'env=bad', env: { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: 'bad' } },
    { label: 'pnpQueryTimeoutMs=2147483648', pnpQueryTimeoutMs: WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1 },
  ];
  for (const platform of ['linux', 'darwin']) {
    for (const config of invalidConfigs) {
      const harness = makeHarness(t, { platform, ports, ...config });
      const probes = await harness.call('debug.session', { action: 'probes' });
      assert.equal(probes.ok, true, `${platform} ${config.label}: ${JSON.stringify(probes)}`);
      assert.equal(probes.value.enumeration.state, 'connectable', `${platform} ${config.label}`);
      assert.equal(probes.value.enumeration.matched, 1, `${platform} ${config.label}`);
      assert.equal(probes.value.enumeration.authorized, 1, `${platform} ${config.label}`);
      assert.deepEqual(probes.value.enumeration.errors, [], `${platform} ${config.label}`);
      assert.equal(probes.value.probes[0].probeRef, 'usb-serial:COM11');

      const open = await harness.call('debug.session', openParams(`non-win-${platform}-${config.label}`, {
        deviceRef: `esp32s3:${mac}`,
        probeRef: 'usb-serial:COM11',
      }));
      assert.equal(open.ok, true, `${platform} ${config.label} open: ${JSON.stringify(open)}`);
      assert.equal(harness.created.length, 1, `${platform} ${config.label} 应正常建立适配器`);
      assert.equal(harness.created[0].adapterSerial, mac);
      assert.equal(harness.pnpCalls.length, 0, `${platform} ${config.label} 不得调用 Windows PnP`);
      const close = await harness.call('debug.session', {
        action: 'close',
        sessionId: open.value.session.sessionId,
        generation: open.value.session.generation,
        reason: `non-win-${platform}-close`,
      });
      assert.equal(close.ok, true, JSON.stringify(close));
      assertCleanReservation(harness.debugTools, `${platform} ${config.label}`);
    }
  }
});

test('Windows PnP query layer: parses sanitized real stdout and runs PowerShell hidden with env-only IDs', async () => {
  const parsed = parseWindowsPnpJson(`\uFEFF${fixture.pnpQueryStdout}`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].instanceId, SERIAL_INTERFACE_ID);
  assert.deepEqual(parsed[0].parentInfo.busRelations, [
    'USB\\VID_303A&PID_1001&MI_00\\7&1b84eadd&0&0000',
    'USB\\VID_303A&PID_1001&MI_02\\7&1b84eadd&0&0002',
  ]);

  const calls = [];
  const records = await queryWindowsPnp([SERIAL_INTERFACE_ID], {
    env: {},
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      return { stdout: fixture.pnpQueryStdout, stderr: '' };
    },
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].parent, PARENT_ID);
  assert.equal(calls.length, 1);
  assert.equal(WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS, 20_000);
  assert.equal(calls[0].options.timeout, WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);
  assert.match(calls[0].command, /powershell(?:\.exe)?$/i);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.env.SKYLIGHT_PNP_INTERFACES, JSON.stringify([SERIAL_INTERFACE_ID]));
  const encodedIndex = calls[0].args.indexOf('-EncodedCommand');
  assert.ok(encodedIndex >= 0, 'PowerShell 脚本经 -EncodedCommand 传递');
  const script = Buffer.from(calls[0].args[encodedIndex + 1], 'base64').toString('utf16le');
  assert.match(script, /Get-PnpDeviceProperty/);
  assert.match(script, /SKYLIGHT_PNP_INTERFACES/);
  assert.doesNotMatch(script, /1B84EADD/, '接口实例 ID 不拼进脚本命令行');

  const empty = await queryWindowsPnp([], { run: async () => { throw new Error('should not run'); } });
  assert.deepEqual(empty, []);
  await assert.rejects(
    () => queryWindowsPnp([SERIAL_INTERFACE_ID], {
      run: async () => { throw new Error('exec failed'); },
    }),
    (error) => error.code === 'pnp-query-failed',
  );
  assert.throws(
    () => parseWindowsPnpJson('{not-json'),
    (error) => error.code === 'pnp-output-invalid',
  );
});

test('Windows PnP query: timeout override, env config, structured timeout error and output-invalid stay distinguishable', async () => {
  const overrideCalls = [];
  const overrideRecords = await queryWindowsPnp([SERIAL_INTERFACE_ID], {
    timeoutMs: 1234,
    env: {},
    run: async (command, args, options) => {
      overrideCalls.push(options);
      return { stdout: fixture.pnpQueryStdout, stderr: '' };
    },
  });
  assert.equal(overrideRecords.length, 1);
  assert.equal(overrideCalls[0].timeout, 1234);

  const envRecords = await queryWindowsPnp([SERIAL_INTERFACE_ID], {
    env: { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: '4321' },
    run: async (command, args, options) => {
      assert.equal(options.timeout, 4321);
      return { stdout: fixture.pnpQueryStdout, stderr: '' };
    },
  });
  assert.equal(envRecords.length, 1);

  await assert.rejects(
    () => queryWindowsPnp([SERIAL_INTERFACE_ID], {
      env: {},
      run: async () => {
        const error = new Error('Command failed');
        error.killed = true;
        error.signal = 'SIGTERM';
        error.code = null;
        throw error;
      },
    }),
    (error) => {
      assert.equal(error.code, 'pnp-query-timeout');
      assert.equal(error.reason, 'pnp-query-timeout');
      assert.equal(error.timeoutMs, WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);
      assert.equal(error.stage, 'windows-pnp-query');
      assert.equal(error.retryable, true);
      assert.match(error.stageDescription, /Get-PnpDeviceProperty/);
      assert.match(error.message, /20000/);
      assert.equal(error.details?.timeoutMs, WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);
      assert.equal(error.details?.retryable, true);
      assert.notEqual(error.code, 'pnp-output-invalid');
      return true;
    },
  );

  await assert.rejects(
    () => queryWindowsPnp([SERIAL_INTERFACE_ID], {
      timeoutMs: 25,
      env: {},
      run: () => new Promise(() => {}),
    }),
    (error) => {
      assert.equal(error.code, 'pnp-query-timeout');
      assert.equal(error.timeoutMs, 25);
      assert.equal(error.stage, 'windows-pnp-query');
      assert.equal(error.retryable, true);
      return true;
    },
  );

  await assert.rejects(
    () => queryWindowsPnp([SERIAL_INTERFACE_ID], {
      timeoutMs: 0,
      env: {},
      run: async () => ({ stdout: fixture.pnpQueryStdout, stderr: '' }),
    }),
    (error) => error.code === WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE,
  );
});

test('Windows PnP timeout config: numeric and env strings share strict positive-integer bounds up to Node setTimeout limit', () => {
  assert.equal(WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS, 2_147_483_647);
  assert.equal(resolveWindowsPnpQueryTimeoutMs({ env: {} }), WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);
  assert.equal(resolveWindowsPnpQueryTimeoutMs({ env: { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: undefined } }), WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);

  const valid = [
    [1, 1], ['1', 1],
    [WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS, WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS],
    [String(WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS), WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS],
    [WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS, WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS],
    [String(WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS), WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS],
    ['  4321  ', 4321],
  ];
  for (const [value, expected] of valid) {
    assert.equal(resolveWindowsPnpQueryTimeoutMs({ timeoutMs: value, env: {} }), expected, `explicit=${String(value)}`);
    assert.equal(
      resolveWindowsPnpQueryTimeoutMs({ env: { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: value } }),
      expected,
      `env=${String(value)}`,
    );
  }
  assert.equal(
    resolveWindowsPnpQueryTimeoutMs({ timeoutMs: 1234, env: { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: '2147483648' } }),
    1234,
    '显式 timeoutMs 优先于越界环境变量',
  );

  const invalid = [
    0, '0', '00', -1, '-1', 1.5, '1.5', NaN, Infinity, -Infinity,
    '', '   ', ' 0 ', '1e3', '0x10', '123ms', '12a', false, true, {}, [],
    WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1, String(WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1),
    9_007_199_254_740_991, '999999999999999999999999999999',
  ];
  for (const value of invalid) {
    for (const source of ['explicit', 'env']) {
      const options = source === 'explicit'
        ? { timeoutMs: value, env: {} }
        : { env: { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: value } };
      assert.throws(
        () => resolveWindowsPnpQueryTimeoutMs(options),
        (error) => {
          assert.equal(error.code, WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE, `${source}=${String(value)}`);
          assert.equal(error.reason, WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE);
          assert.equal(error.retryable, false);
          assert.equal(error.details?.maxTimeoutMs, WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS);
          assert.equal(error.details?.source, source === 'explicit' ? 'timeoutMs' : WINDOWS_PNP_QUERY_TIMEOUT_ENV);
          assert.match(error.message, /2147483647/);
          return true;
        },
        `${source}=${String(value)} 应报配置错误`,
      );
    }
  }
});

test('Windows PnP query layer: out-of-range timeout config fails before execFile without truncation', async () => {
  const invalidCases = [
    [WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1, undefined],
    [String(WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1), undefined],
    [undefined, String(WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1)],
    [undefined, '999999999999999999999999999999'],
    [undefined, 'bad'],
    [undefined, ''],
    [undefined, '1.5'],
    [undefined, '-5'],
    [NaN, undefined],
  ];
  for (const [timeoutMs, envValue] of invalidCases) {
    let runCalls = 0;
    await assert.rejects(
      () => queryWindowsPnp([SERIAL_INTERFACE_ID], {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        env: envValue === undefined ? {} : { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: envValue },
        run: async () => { runCalls += 1; return { stdout: fixture.pnpQueryStdout, stderr: '' }; },
      }),
      (error) => {
        assert.equal(error.code, WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE);
        assert.equal(error.reason, WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE);
        assert.equal(error.retryable, false);
        assert.equal(error.details?.maxTimeoutMs, WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS);
        assert.equal(error.stage, undefined);
        assert.notEqual(error.code, 'pnp-query-timeout');
        assert.notEqual(error.code, 'pnp-output-invalid');
        return true;
      },
    );
    assert.equal(runCalls, 0, `越界配置 ${String(timeoutMs ?? envValue)} 不得启动 execFile`);
  }

  let seenOptions = null;
  await queryWindowsPnp([SERIAL_INTERFACE_ID], {
    timeoutMs: WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS,
    env: {},
    run: async (command, args, options) => {
      seenOptions = options;
      return { stdout: fixture.pnpQueryStdout, stderr: '' };
    },
  });
  assert.equal(seenOptions.timeout, WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS, '上限值不得被截断');
});

test('Windows PnP plan: out-of-range timeout config rejects before query with structured error and zero driver work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [queryTimeoutMs, envValue] of [
    [WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1, undefined],
    [undefined, String(WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1)],
    [undefined, 'not-a-number'],
  ]) {
    let queryCalls = 0;
    const plan = await resolveWindowsProbePlan({
      ports: FIXTURE_PORTS,
      env: envValue === undefined ? {} : { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: envValue },
      ...(queryTimeoutMs === undefined ? {} : { queryTimeoutMs }),
      queryPnp: (interfaceIds, options) => {
        queryCalls += 1;
        return clone(FIXTURE_RECORDS);
      },
    });
    assert.equal(plan.resolved.length, 0);
    assert.equal(plan.failed, true);
    assert.equal(queryCalls, 0, '启动查询前拒绝越界预算');
    assert.equal(plan.errors.length, 1);
    const error = plan.errors[0];
    assert.equal(error.code, 'probe-pnp-query-failed');
    assert.equal(error.reason, WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE);
    assert.equal(error.retryable, false);
    assert.equal(error.maxTimeoutMs, undefined);
    assert.equal(error.timeoutMs, undefined);
  }
});

test('Windows PnP query: default 20s budget accepts 6s/19s slow runs and rejects over budget with structured timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const delayMs of [6_000, 19_000]) {
    let seenOptions = null;
    const pending = queryWindowsPnp([SERIAL_INTERFACE_ID], {
      env: {},
      run: (command, args, options) => {
        seenOptions = options;
        return new Promise((resolve) => {
          setTimeout(() => resolve({ stdout: fixture.pnpQueryStdout, stderr: '' }), delayMs);
        });
      },
    });
    t.mock.timers.tick(delayMs);
    const records = await pending;
    assert.equal(records.length, 1, `delay=${delayMs}ms 应在默认 20s 预算内成功`);
    assert.equal(seenOptions.timeout, WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);
  }

  let runCalls = 0;
  const pending = queryWindowsPnp([SERIAL_INTERFACE_ID], {
    env: {},
    run: () => {
      runCalls += 1;
      return new Promise(() => {});
    },
  });
  t.mock.timers.tick(WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS + 1);
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'pnp-query-timeout');
    assert.equal(error.timeoutMs, WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);
    assert.equal(error.stage, 'windows-pnp-query');
    assert.equal(error.retryable, true);
    assert.equal(error.details?.reason, 'pnp-query-timeout');
    return true;
  });
  assert.equal(runCalls, 1);
});

test('Windows PnP plan: default 20s budget accepts 6s/19s slow query stand-ins and rejects over budget without driver work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const delayMs of [6_000, 19_000]) {
    let seenOptions = null;
    const pending = resolveWindowsProbePlan({
      ports: FIXTURE_PORTS,
      env: {},
      queryPnp: (interfaceIds, options) => {
        seenOptions = options;
        return new Promise((resolve) => {
          setTimeout(() => resolve(clone(FIXTURE_RECORDS)), delayMs);
        });
      },
    });
    t.mock.timers.tick(delayMs);
    const plan = await pending;
    assert.equal(plan.resolved.length, 1, `delay=${delayMs}ms 探针计划应在默认预算内成功`);
    assert.equal(plan.failed, false);
    assert.equal(plan.errors.length, 0);
    assert.equal(seenOptions.timeoutMs, WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);
  }

  const pending = resolveWindowsProbePlan({
    ports: FIXTURE_PORTS,
    env: {},
    queryPnp: () => new Promise(() => {}),
  });
  t.mock.timers.tick(WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS + 1);
  const plan = await pending;
  assert.equal(plan.resolved.length, 0);
  assert.equal(plan.failed, true);
  const error = plan.errors[0];
  assert.equal(error.code, 'probe-pnp-query-failed');
  assert.equal(error.reason, 'pnp-query-timeout');
  assert.equal(error.timeoutMs, WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS);
  assert.equal(error.stage, 'windows-pnp-query');
  assert.equal(error.retryable, true);
  assert.match(error.message, /20000/);
});

test('Windows PnP service: timeout config override rejects with structured error, zero adapter and zero reservation', async (t) => {
  let seenTimeout = null;
  const harness = makeHarness(t, {
    pnpQueryTimeoutMs: 25,
    pnpQuery: (interfaceIds, options) => {
      seenTimeout = options?.timeoutMs ?? null;
      return new Promise(() => {});
    },
  });
  const probes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.state, 'no-probe');
  assert.equal(probes.value.enumeration.reason, 'enumeration-failed');
  assert.equal(probes.value.enumeration.matched, 0);
  const error = probes.value.enumeration.errors[0];
  assert.equal(error.code, 'probe-pnp-query-failed');
  assert.equal(error.reason, 'pnp-query-timeout');
  assert.equal(error.timeoutMs, 25);
  assert.equal(error.stage, 'windows-pnp-query');
  assert.equal(error.retryable, true);
  assert.match(error.stageDescription ?? '', /Get-PnpDeviceProperty/);
  assert.deepEqual(
    Object.keys(error).sort(),
    ['code', 'reason', 'retryable', 'stage', 'stageDescription', 'timeoutMs'],
    '超时错误脱敏后仍保留结构化诊断字段',
  );
  assert.equal(Object.hasOwn(error, 'path'), false);
  assert.equal(Object.hasOwn(error, 'interfaceInstanceId'), false);
  assert.equal(JSON.stringify(probes).includes('COM20'), false, '超时脱敏不得回显候选定位器');
  assert.equal(seenTimeout, 25, '配置预算应透传给可注入查询入口');
  assert.equal(harness.created.length, 0, '超预算零适配器');
  assertCleanReservation(harness.debugTools, '超预算探针枚举');

  const open = await harness.call('debug.session', openParams('win-pnp-timeout-open'));
  assert.equal(open.ok, false, JSON.stringify(open));
  assert.equal(open.error.code, 'permission_denied');
  assert.equal(open.error.details?.reason, 'probe-ref-not-found');
  const openTimeoutError = open.error.details?.enumerationErrors?.[0];
  assert.equal(openTimeoutError?.reason, 'pnp-query-timeout');
  assert.equal(openTimeoutError?.timeoutMs, 25);
  assert.equal(openTimeoutError?.stage, 'windows-pnp-query');
  assert.equal(openTimeoutError?.retryable, true);
  assert.deepEqual(
    Object.keys(openTimeoutError ?? {}).sort(),
    ['code', 'reason', 'retryable', 'stage', 'stageDescription', 'timeoutMs'],
    'open 未命中脱敏后仍保留超时诊断字段',
  );
  assert.equal(JSON.stringify(open).includes('COM20'), false, 'open 超时不得回显候选定位器');
  assert.equal(harness.created.length, 0, '超预算 open 零适配器');
  assertCleanReservation(harness.debugTools, '超预算 open');
});

test('Windows PnP service: env timeout override reaches query seam; default registry path still configurable', async (t) => {
  let seenTimeout = null;
  const harness = makeHarness(t, {
    env: { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: '4321' },
    pnpQuery: async (interfaceIds, options) => {
      seenTimeout = options?.timeoutMs ?? null;
      return clone(FIXTURE_RECORDS);
    },
  });
  const probes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.state, 'connectable');
  assert.equal(probes.value.enumeration.matched, 1);
  assert.equal(seenTimeout, 4321);
  assert.equal(harness.created.length, 0);
  assertCleanReservation(harness.debugTools, 'env override');
});

test('Windows PnP: timeout enumeration preserves caller selection/identity snapshot until rediscovery', async (t) => {
  let current = makeRecord();
  let mode = 'ok';
  const harness = makeHarness(t, {
    pnpQuery: async (interfaceIds) => {
      if (mode === 'timeout') {
        return queryWindowsPnp(interfaceIds, {
          timeoutMs: 25,
          env: {},
          run: () => new Promise(() => {}),
        });
      }
      return [clone(current)];
    },
  });
  const initial = await harness.call('debug.session', { action: 'probes' });
  assert.equal(initial.value.enumeration.matched, 1);

  current = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
  mode = 'timeout';
  const timeoutProbes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(timeoutProbes.ok, true, JSON.stringify(timeoutProbes));
  assert.equal(timeoutProbes.value.enumeration.state, 'no-probe');
  assert.equal(timeoutProbes.value.enumeration.reason, 'enumeration-failed');
  assert.equal(timeoutProbes.value.enumeration.errors[0].reason, 'pnp-query-timeout');
  assert.equal(timeoutProbes.value.enumeration.errors[0].timeoutMs, 25);

  mode = 'ok';
  const afterTimeout = await harness.call('debug.session', openParams('win-pnp-timeout-selection'));
  assert.equal(afterTimeout.ok, false, JSON.stringify(afterTimeout));
  assert.equal(afterTimeout.error.code, 'permission_denied');
  assert.equal(afterTimeout.error.details?.reason, 'probe-identity-changed');
  assert.equal(harness.created.length, 0, '超时不得清空旧身份快照');
  assertCleanReservation(harness.debugTools, 'timeout 后旧选择保留');

  const rediscovered = await harness.call('debug.session', { action: 'probes' });
  assert.equal(rediscovered.value.enumeration.matched, 1);
  const opened = await harness.call('debug.session', openParams('win-pnp-timeout-rediscovered'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(harness.created.length, 1);
  assert.equal(harness.created[0].adapterSerial, MAC);
  const close = await harness.call('debug.session', {
    action: 'close',
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    reason: 'win-pnp-timeout-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(harness.debugTools, 'timeout recovery close');
});

test('Windows PnP: production PowerShell 5.1 script handles scalar IDs for single and dual boards', { skip: process.platform !== 'win32' ? 'Windows PowerShell 5.1 only' : false }, async () => {
  const secondInterface = 'USB\\VID_303A&PID_1001&MI_00\\7&ABCDEF01&0&0000';
  const ids = [SERIAL_INTERFACE_ID, secondInterface];
  for (const count of [1, 2]) {
    const requested = ids.slice(0, count);
    let runs = 0;
    const records = await queryWindowsPnp(requested, {
      run: (command, args, options) => {
        runs += 1;
        const index = args.indexOf('-EncodedCommand');
        assert.ok(index >= 0);
        const script = Buffer.from(args[index + 1], 'base64').toString('utf16le');
        assert.match(script, /ConvertFrom-Json/);
        assert.doesNotMatch(script, /\$ids = @\(ConvertFrom-Json/, 'Windows PowerShell 5.1 不得把 JSON 数组包成单个嵌套对象');
        const patched = `function Read-SkylightFakeProperty { param($InstanceId, $ErrorAction) }\n${script.replaceAll('Get-PnpDeviceProperty', 'Read-SkylightFakeProperty')}`;
        const nextArgs = [...args];
        nextArgs[index + 1] = Buffer.from(patched, 'utf16le').toString('base64');
        const stdout = execFileSync(command, nextArgs, { ...options, encoding: 'utf8' });
        return { stdout, stderr: '' };
      },
    });
    assert.equal(runs, 1);
    assert.equal(records.length, count, `count=${count}: ${JSON.stringify(records)}`);
    assert.deepEqual(records.map((entry) => entry.instanceId), requested);
    assert.equal(records.every((entry) => entry.exists === false), true);
  }
});

test('Windows PnP: real production PowerShell query fits default 20s budget (opt-in)', {
  skip: process.platform !== 'win32' ? 'Windows PowerShell 5.1 only'
    : (process.env[REAL_PNP_TIMING_ENV] === '1' ? false : `set ${REAL_PNP_TIMING_ENV}=1 to run the local Windows PnP timing check`),
}, async (t) => {
  const started = performance.now();
  const records = await queryWindowsPnp([SERIAL_INTERFACE_ID], { env: {} });
  const elapsedMs = performance.now() - started;
  t.diagnostic(`real Windows PnP query elapsed=${elapsedMs.toFixed(1)}ms budget=${WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS}ms records=${records.length}`);
  assert.equal(records.length, 1);
  assert.equal(records[0].instanceId, SERIAL_INTERFACE_ID);
  assert.ok(
    elapsedMs >= 0 && elapsedMs < WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS,
    `实机 PnP 查询耗时 ${elapsedMs.toFixed(1)}ms 超出默认预算 ${WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS}ms`,
  );
});

test('Windows PnP: two valid composite boards allow explicit target selection with same-parent identity', async (t) => {
  const macB = 'AA:BB:CC:DD:EE:02';
  const interfaceB = 'USB\\VID_303A&PID_1001&MI_00\\7&2B84EADD&0&0000';
  const jtagB = 'USB\\VID_303A&PID_1001&MI_02\\7&2B84EADD&0&0002';
  const portB = makePort({ path: 'COM21', serialNumber: '7&2B84EADD&0&0000', pnpId: interfaceB });
  const recordB = makeRecord({
    interfaceId: interfaceB,
    serialInterfaceId: interfaceB,
    jtagInterfaceId: jtagB,
    parentMac: macB,
  });
  const { call, created, debugTools } = makeHarness(t, {
    ports: [makePort(), portB],
    pnpQuery: async () => [clone(FIXTURE_RECORDS[0]), recordB],
  });
  const probes = await call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.matched, 2);
  assert.equal(probes.value.enumeration.authorized, 2);
  const open = await call('debug.session', openParams('win-pnp-two-select', {
    deviceRef: `esp32s3:${macB}`,
    probeRef: 'usb-serial:COM21',
  }));
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(created.length, 1);
  assert.equal(created[0].probe.probeRef, 'usb-serial:COM21');
  assert.equal(created[0].expectedSerial, macB);
  assert.equal(created[0].adapterSerial, macB);
  assert.equal(created[0].probe.rawProbe.parentPnpId, `USB\\VID_303A&PID_1001\\${macB}`);
  assert.equal(created[0].probe.rawProbe.jtagInterfaceId.toUpperCase(), jtagB.toUpperCase());
  const close = await call('debug.session', {
    action: 'close',
    sessionId: open.value.session.sessionId,
    generation: open.value.session.generation,
    reason: 'win-pnp-two-select-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(debugTools, 'after two-board close');
});

test('Windows PnP: container or parent-hub drift across discovery/open/final is rejected without adapter or reservation', async (t) => {
  const newGuid = '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}';
  const cases = [
    { label: 'container-changed-at-open-initial', start: 2, mutate: 'container' },
    { label: 'container-changed-at-final', start: 3, mutate: 'container' },
    { label: 'container-lost-at-final', start: 3, mutate: 'containerMissing' },
    { label: 'parent-hub-changed-at-final', start: 3, mutate: 'hub' },
  ];
  for (const { label, start, mutate } of cases) {
    let calls = 0;
    const harness = makeHarness(t, {
      pnpQuery: async () => {
        const index = ++calls;
        const changed = index >= start;
        const record = makeRecord(changed && mutate === 'container'
          ? { containerId: newGuid }
          : changed && mutate === 'containerMissing'
            ? { containerId: null }
            : {});
        if (changed && mutate === 'hub') record.parentInfo.parent = 'USB\\ROOT_HUB30\\5&00000002&0&0';
        return [record];
      },
    });
    const probes = await harness.call('debug.session', { action: 'probes' });
    assert.equal(probes.ok, true, `${label}: ${JSON.stringify(probes)}`);
    assert.equal(probes.value.enumeration.matched, 1, label);
    const open = await harness.call('debug.session', openParams(`win-pnp-${label}`));
    assert.equal(open.ok, false, `${label}: ${JSON.stringify(open)}`);
    assert.equal(open.error.code, 'permission_denied', `${label}: ${JSON.stringify(open.error)}`);
    assert.equal(open.error.executed, false, label);
    assert.equal(open.error.details?.reason, 'probe-identity-changed', `${label}: ${JSON.stringify(open.error)}`);
    assert.equal(harness.created.length, 0, `${label}: 零适配器`);
    assertCleanReservation(harness.debugTools, label);
  }
});

test('Windows PnP: MI_02 replacement after discovery rejects open, then rediscovery of stable target connects', async (t) => {
  const newJtag = `${JTAG_INTERFACE_ID}A`;
  let calls = 0;
  const harness = makeHarness(t, {
    pnpQuery: async () => {
      const index = ++calls;
      return [makeRecord(index >= 2 ? { jtagInterfaceId: newJtag } : {})];
    },
  });
  const probes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.matched, 1);
  const rejected = await harness.call('debug.session', openParams('win-pnp-jtag-replaced'));
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.error.code, 'permission_denied');
  assert.equal(rejected.error.details?.reason, 'probe-identity-changed', JSON.stringify(rejected.error));
  assert.equal(harness.created.length, 0, '接口替换被拒绝时零适配器');
  assertCleanReservation(harness.debugTools, 'jtag replaced reject');
  assert.equal(harness.pnpCalls.length, 2, 'open 初查即拒绝，不进入驱动');

  const rediscovered = await harness.call('debug.session', { action: 'probes' });
  assert.equal(rediscovered.ok, true, JSON.stringify(rediscovered));
  assert.equal(rediscovered.value.enumeration.matched, 1);
  assert.equal(rediscovered.value.probes[0].jtagInterfaceId.toUpperCase(), newJtag.toUpperCase());
  const open = await harness.call('debug.session', openParams('win-pnp-jtag-rediscovered'));
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(harness.created.length, 1);
  assert.equal(harness.created[0].expectedSerial, MAC);
  assert.equal(harness.created[0].adapterSerial, MAC);
  assert.equal(harness.created[0].probe.rawProbe.jtagInterfaceId.toUpperCase(), newJtag.toUpperCase());
  const close = await harness.call('debug.session', {
    action: 'close',
    sessionId: open.value.session.sessionId,
    generation: open.value.session.generation,
    reason: 'win-pnp-jtag-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(harness.debugTools, 'after rediscovered close');

  let lateCalls = 0;
  const lateHarness = makeHarness(t, {
    pnpQuery: async () => {
      const index = ++lateCalls;
      return [makeRecord(index >= 3 ? { jtagInterfaceId: newJtag } : {})];
    },
  });
  assert.equal((await lateHarness.call('debug.session', { action: 'probes' })).value.enumeration.matched, 1);
  const lateRejected = await lateHarness.call('debug.session', openParams('win-pnp-jtag-final-replaced'));
  assert.equal(lateRejected.ok, false, JSON.stringify(lateRejected));
  assert.equal(lateRejected.error.details?.reason, 'probe-identity-changed', JSON.stringify(lateRejected.error));
  assert.equal(lateHarness.created.length, 0, '最终提交前接口替换零适配器');
  assertCleanReservation(lateHarness.debugTools, 'jtag final replaced reject');
});

test('Windows PnP: conflict evidence from incomplete candidates rejects affected target while independent device opens', async (t) => {
  const fragment = '7&ABCDEF01&0&0000';
  const conflictInterface = SERIAL_INTERFACE_ID.replace('7&1B84EADD&0&0000', fragment);
  const conflictJtag = JTAG_INTERFACE_ID.replace('7&1B84EADD&0&0002', '7&ABCDEF01&0&0002');
  const independentMac = '11:22:33:44:55:66';
  const independentInterface = 'USB\\VID_303A&PID_1001&MI_00\\7&3B84EADD&0&0000';
  const independentJtag = 'USB\\VID_303A&PID_1001&MI_02\\7&3B84EADD&0&0002';
  for (const variant of ['same-com', 'same-mac']) {
    const conflictPath = variant === 'same-com' ? 'COM20' : 'COM21';
    const conflictRecord = makeRecord({
      interfaceId: conflictInterface,
      serialInterfaceId: conflictInterface,
      jtagInterfaceId: conflictJtag,
      parentMac: variant === 'same-com' ? 'AA:BB:CC:DD:EE:FF' : MAC,
      busRelations: [conflictInterface],
    });
    const independentRecord = makeRecord({
      interfaceId: independentInterface,
      serialInterfaceId: independentInterface,
      jtagInterfaceId: independentJtag,
      parentMac: independentMac,
    });
    const independentPort = makePort({
      path: 'COM22',
      serialNumber: '7&3B84EADD&0&0000',
      pnpId: independentInterface,
    });
    const harness = makeHarness(t, {
      ports: [
        makePort(),
        makePort({ path: conflictPath, serialNumber: fragment, pnpId: conflictInterface }),
        independentPort,
      ],
      pnpQuery: async () => [clone(FIXTURE_RECORDS[0]), conflictRecord, independentRecord],
    });
    const probes = await harness.call('debug.session', { action: 'probes' });
    assert.equal(probes.ok, true, `${variant}: ${JSON.stringify(probes)}`);
    assert.equal(probes.value.enumeration.matched, 1, `${variant}: 仅独立无冲突设备可用`);
    assert.equal(probes.value.probes.length, 1);
    assert.equal(probes.value.probes[0].probeRef, 'usb-serial:COM22');
    assert.equal(probes.value.probes[0].mac, independentMac);
    const expectedConflict = variant === 'same-com' ? 'duplicate-port-path' : 'duplicate-mac-identity';
    const reasons = probes.value.enumeration.errors.map((entry) => entry.reason);
    assert.ok(reasons.includes(expectedConflict), `${variant}: ${JSON.stringify(reasons)}`);
    assert.ok(reasons.includes('jtag-interface-missing'), `${variant}: ${JSON.stringify(reasons)}`);
    const rejectedOpen = await harness.call('debug.session', openParams(`win-pnp-conflict-${variant}`));
    assert.equal(rejectedOpen.ok, false, `${variant}: ${JSON.stringify(rejectedOpen)}`);
    assert.equal(rejectedOpen.error.code, 'permission_denied');
    assert.equal(rejectedOpen.error.details?.reason, 'probe-ref-not-found');
    assert.ok(
      rejectedOpen.error.details?.enumerationErrors?.some((entry) => entry.reason === expectedConflict),
      `${variant}: ${JSON.stringify(rejectedOpen.error.details)}`,
    );
    assert.equal(harness.created.length, 0, `${variant}: 受影响目标不得构造适配器`);
    assertCleanReservation(harness.debugTools, `conflict-${variant}-rejected`);
    const independentOpen = await harness.call('debug.session', openParams(`win-pnp-conflict-${variant}-independent`, {
      deviceRef: `esp32s3:${independentMac}`,
      probeRef: 'usb-serial:COM22',
    }));
    assert.equal(independentOpen.ok, true, `${variant}: ${JSON.stringify(independentOpen)}`);
    assert.equal(harness.created.length, 1);
    assert.equal(harness.created[0].probe.probeRef, 'usb-serial:COM22');
    assert.equal(harness.created[0].expectedSerial, independentMac);
    assert.equal(harness.created[0].adapterSerial, independentMac);
    const close = await harness.call('debug.session', {
      action: 'close',
      sessionId: independentOpen.value.session.sessionId,
      generation: independentOpen.value.session.generation,
      reason: `win-pnp-conflict-${variant}-close`,
    });
    assert.equal(close.ok, true, JSON.stringify(close));
    assertCleanReservation(harness.debugTools, `conflict-${variant}-closed`);
  }
});

test('Windows PnP: serialNumber that looks like MAC does not bypass trusted interface association or same-parent verification', async (t) => {
  for (const [label, pnpId] of [['missing', undefined], ['parent-shaped', PARENT_ID]]) {
    const harness = makeHarness(t, {
      ports: [makePort({ pnpId, serialNumber: MAC })],
    });
    const probes = await harness.call('debug.session', { action: 'probes' });
    assert.equal(probes.ok, true, `${label}: ${JSON.stringify(probes)}`);
    assert.equal(probes.value.enumeration.matched, 0, label);
    assert.equal(probes.value.enumeration.state, 'no-probe', label);
    assert.equal(probes.value.enumeration.unrecognized, 1, label);
    assert.equal(probes.value.enumeration.errors.length, 1, label);
    assert.equal(probes.value.enumeration.errors[0].code, 'probe-identity-incomplete', label);
    assert.equal(probes.value.enumeration.errors[0].reason, 'pnp-interface-id-missing', label);
    assert.equal(harness.pnpCalls.length, 0, `${label}: 不得跳过同父核验却调用或接受`);
    const open = await harness.call('debug.session', openParams(`win-pnp-mac-without-interface-${label}`));
    assert.equal(open.ok, false, `${label}: ${JSON.stringify(open)}`);
    assert.equal(open.error.code, 'permission_denied', label);
    assert.equal(open.error.details?.reason, 'probe-ref-not-found', label);
    assert.equal(harness.created.length, 0, `${label}: 零适配器`);
    assertCleanReservation(harness.debugTools, `mac-without-interface-${label}`);
  }
});

test('Windows PnP: shared physical port lock blocks composite open with zero adapter and no residual reservation', async (t) => {
  const lock = new PhysicalPortLock();
  const harness = makeHarness(t, { physicalPortLock: lock });
  const probes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.matched, 1);
  const token = lock.acquire(physicalPortResourceKeys({ path: 'COM20' }), { ownerId: 'serial-owner', projectKey: PROJECT });
  assert.notEqual(token, null);
  const open = await harness.call('debug.session', openParams('win-pnp-locked'));
  assert.equal(open.ok, false, JSON.stringify(open));
  assert.equal(open.error.code, 'busy', JSON.stringify(open.error));
  assert.equal(harness.created.length, 0, '共享锁占用时零适配器');
  assertCleanReservation(harness.debugTools, 'locked open');
  assert.equal(lock.release('serial-owner', token), true);
});

test('Windows PnP: missing-JTAG discovery preserves caller selection until original caller rediscovers stable target', async (t) => {
  let current = makeRecord();
  const harness = makeHarness(t, { pnpQuery: async () => [current] });
  const discover = () => harness.call('debug.session', { action: 'probes' });
  const open = (requestId) => harness.call('debug.session', openParams(requestId));
  assert.equal((await discover()).value.enumeration.matched, 1);

  const changed = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
  current = changed;
  const before = await open('win-pnp-blocked-before');
  assert.equal(before.ok, false, JSON.stringify(before));
  assert.equal(before.error.details?.reason, 'probe-identity-changed');
  assert.equal(harness.created.length, 0);
  assertCleanReservation(harness.debugTools, 'blocked before');

  current = makeRecord({ busRelations: [SERIAL_INTERFACE_ID] });
  const missing = await discover();
  assert.equal(missing.ok, true, JSON.stringify(missing));
  assert.equal(missing.value.enumeration.matched, 0);
  assert.equal(missing.value.enumeration.errors[0].reason, 'jtag-interface-missing');

  current = changed;
  const afterMissing = await open('win-pnp-blocked-after-missing');
  assert.equal(afterMissing.ok, false, JSON.stringify(afterMissing));
  assert.equal(afterMissing.error.code, 'permission_denied');
  assert.equal(afterMissing.error.details?.reason, 'probe-identity-changed', JSON.stringify(afterMissing.error));
  assert.equal(harness.created.length, 0);
  assertCleanReservation(harness.debugTools, 'blocked after missing scan');

  const rediscovered = await discover();
  assert.equal(rediscovered.value.enumeration.matched, 1);
  const opened = await open('win-pnp-blocked-recovered');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(harness.created.length, 1);
  assert.equal(harness.created[0].adapterSerial, MAC);
  const close = await harness.call('debug.session', {
    action: 'close',
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    reason: 'win-pnp-blocked-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(harness.debugTools, 'after blocked recovery close');
});

test('Windows PnP: empty scan and unrelated target discovery do not overwrite existing selection', async (t) => {
  const otherMac = 'AA:BB:CC:DD:EE:02';
  const otherInterface = 'USB\\VID_303A&PID_1001&MI_00\\7&2B84EADD&0&0000';
  const otherJtag = 'USB\\VID_303A&PID_1001&MI_02\\7&2B84EADD&0&0002';
  const otherPort = makePort({ path: 'COM21', serialNumber: '7&2B84EADD&0&0000', pnpId: otherInterface });
  const otherRecord = makeRecord({
    interfaceId: otherInterface,
    serialInterfaceId: otherInterface,
    jtagInterfaceId: otherJtag,
    parentMac: otherMac,
  });
  let currentPorts = FIXTURE_PORTS;
  let currentRecord = makeRecord();
  const harness = makeHarness(t, {
    ports: () => currentPorts,
    pnpQuery: async (interfaceIds) => (interfaceIds.includes(otherInterface)
      ? [clone(otherRecord)]
      : [clone(currentRecord)]),
  });
  assert.equal((await harness.call('debug.session', { action: 'probes' })).value.enumeration.matched, 1);

  const changed = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
  currentRecord = makeRecord({ exists: false });
  const empty = await harness.call('debug.session', { action: 'probes' });
  assert.equal(empty.value.enumeration.matched, 0);
  assert.equal(empty.value.enumeration.errors[0].reason, 'interface-not-present');
  currentRecord = changed;
  const afterEmpty = await harness.call('debug.session', openParams('win-pnp-after-empty-scan'));
  assert.equal(afterEmpty.ok, false, JSON.stringify(afterEmpty));
  assert.equal(afterEmpty.error.details?.reason, 'probe-identity-changed');
  assert.equal(harness.created.length, 0);
  assertCleanReservation(harness.debugTools, 'after empty scan');

  currentPorts = [otherPort];
  const unrelated = await harness.call('debug.session', { action: 'probes' });
  assert.equal(unrelated.value.enumeration.matched, 1);
  assert.equal(unrelated.value.probes[0].probeRef, 'usb-serial:COM21');

  currentPorts = FIXTURE_PORTS;
  currentRecord = changed;
  const afterUnrelated = await harness.call('debug.session', openParams('win-pnp-after-unrelated-scan'));
  assert.equal(afterUnrelated.ok, false, JSON.stringify(afterUnrelated));
  assert.equal(afterUnrelated.error.details?.reason, 'probe-identity-changed');
  assert.equal(harness.created.length, 0);
  assertCleanReservation(harness.debugTools, 'after unrelated target scan');

  const rediscovered = await harness.call('debug.session', { action: 'probes' });
  assert.equal(rediscovered.value.enumeration.matched, 1);
  const opened = await harness.call('debug.session', openParams('win-pnp-after-unrelated-recovered'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(harness.created.length, 1);
  const close = await harness.call('debug.session', {
    action: 'close',
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    reason: 'win-pnp-unrelated-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(harness.debugTools, 'after unrelated recovery close');
});

test('Windows PnP: another client in the same project cannot replace caller discovery selection', async (t) => {
  let current = makeRecord();
  const harness = makeHarness(t, { pnpQuery: async () => [current] });
  const discover = () => harness.call('debug.session', { action: 'probes' });
  assert.equal((await discover()).value.enumeration.matched, 1);

  current = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
  const tokenB = harness.harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const clientBProbes = await harness.harness.dispatcher.dispatchDebug({
    action: 'debug.session',
    params: { projectKey: PROJECT, action: 'probes' },
    client: { kind: 'mcp', pid: 2 },
  }, { token: tokenB });
  assert.equal(clientBProbes.ok, true, JSON.stringify(clientBProbes));
  assert.equal(clientBProbes.value.enumeration.matched, 1);

  const clientAOpen = await harness.call('debug.session', openParams('win-pnp-other-client-selection'));
  assert.equal(clientAOpen.ok, false, JSON.stringify(clientAOpen));
  assert.equal(clientAOpen.error.code, 'permission_denied');
  assert.equal(clientAOpen.error.details?.reason, 'probe-identity-changed');
  assert.equal(harness.created.length, 0);
  assertCleanReservation(harness.debugTools, 'other client selection');

  const rediscovered = await discover();
  assert.equal(rediscovered.value.enumeration.matched, 1);
  const opened = await harness.call('debug.session', openParams('win-pnp-other-client-recovered'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(harness.created.length, 1);
  const close = await harness.call('debug.session', {
    action: 'close',
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    reason: 'win-pnp-other-client-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(harness.debugTools, 'after other client recovery close');
});

test('Windows PnP: MI_00 interface container evidence is tracked separately and loss/change is rejected', async (t) => {
  const newGuid = '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}';
  for (const { label, start, mutate } of [
    { label: 'interface-container-lost-at-open-initial', start: 2, mutate: 'delete' },
    { label: 'interface-container-lost-at-final', start: 3, mutate: 'delete' },
    { label: 'interface-container-changed-at-open-initial', start: 2, mutate: 'change' },
    { label: 'interface-container-changed-at-final', start: 3, mutate: 'change' },
  ]) {
    let calls = 0;
    const harness = makeHarness(t, {
      pnpQuery: async () => {
        const index = ++calls;
        const record = makeRecord();
        if (index >= start && mutate === 'delete') delete record.containerId;
        if (index >= start && mutate === 'change') record.containerId = newGuid;
        return [record];
      },
    });
    const probes = await harness.call('debug.session', { action: 'probes' });
    assert.equal(probes.value.enumeration.matched, 1, label);
    const open = await harness.call('debug.session', openParams(`win-pnp-${label}`));
    assert.equal(open.ok, false, `${label}: ${JSON.stringify(open)}`);
    assert.equal(open.error.code, 'permission_denied', label);
    if (mutate === 'delete') {
      assert.equal(open.error.details?.reason, 'probe-identity-changed', `${label}: ${JSON.stringify(open.error)}`);
    } else {
      assert.equal(open.error.details?.reason, 'probe-ref-not-found', `${label}: ${JSON.stringify(open.error)}`);
      assert.ok(
        open.error.details?.enumerationErrors?.some((entry) => entry.reason === 'container-id-mismatch'),
        `${label}: ${JSON.stringify(open.error.details)}`,
      );
    }
    assert.equal(harness.created.length, 0, `${label}: 接口容器证据消失/变化不得被父值掩盖`);
    assertCleanReservation(harness.debugTools, label);
  }

  let calls = 0;
  const recovery = makeHarness(t, {
    pnpQuery: async () => [makeRecord(++calls >= 2 ? { containerId: newGuid, parentContainerId: newGuid } : {})],
  });
  assert.equal((await recovery.call('debug.session', { action: 'probes' })).value.enumeration.matched, 1);
  const rejected = await recovery.call('debug.session', openParams('win-pnp-container-recovery-before'));
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.error.details?.reason, 'probe-identity-changed');
  assert.equal(recovery.created.length, 0);
  assertCleanReservation(recovery.debugTools, 'container recovery rejected');
  const rediscovered = await recovery.call('debug.session', { action: 'probes' });
  assert.equal(rediscovered.value.enumeration.matched, 1);
  assert.equal(rediscovered.value.probes[0].containerId, newGuid);
  assert.equal(rediscovered.value.probes[0].parentContainerId, newGuid);
  const opened = await recovery.call('debug.session', openParams('win-pnp-container-recovered'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(recovery.created.length, 1);
  assert.equal(recovery.created[0].probe.rawProbe.containerId, newGuid);
  assert.equal(recovery.created[0].probe.rawProbe.parentContainerId, newGuid);
  const close = await recovery.call('debug.session', {
    action: 'close',
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    reason: 'win-pnp-container-recovery-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(recovery.debugTools, 'container recovery closed');
});

test('Windows PnP: port alias and moved path keep stable-target selection and reject sustained drift', async (t) => {
  for (const variant of ['case-path', 'other-path']) {
    let current = makeRecord();
    const ports = [makePort()];
    const harness = makeHarness(t, {
      ports: () => ports.map((port) => clone(port)),
      pnpQuery: async () => [current],
    });
    const discover = () => harness.call('debug.session', { action: 'probes' });
    const open = (requestId) => harness.call('debug.session', openParams(requestId, {
      probeRef: `usb-serial:${ports[0].path}`,
    }));
    const initial = await discover();
    assert.equal(initial.ok, true, `${variant}: ${JSON.stringify(initial)}`);
    assert.equal(initial.value.enumeration.matched, 1, variant);

    current = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
    const first = await open(`win-pnp-${variant}-first`);
    assert.equal(first.ok, false, `${variant}: ${JSON.stringify(first)}`);
    assert.equal(first.error.code, 'permission_denied', `${variant}: ${JSON.stringify(first.error)}`);
    assert.equal(first.error.executed, false, variant);
    assert.equal(first.error.details?.reason, 'probe-identity-changed', `${variant}: ${JSON.stringify(first.error)}`);
    assert.equal(harness.created.length, 0, `${variant}: 持续漂移不得构造适配器`);
    assertCleanReservation(harness.debugTools, `${variant}-first`);

    if (variant === 'case-path') ports[0].path = 'com20';
    if (variant === 'other-path') ports[0].path = 'COM21';
    const sustained = await open(`win-pnp-${variant}-sustained`);
    assert.equal(sustained.ok, false, `${variant}: ${JSON.stringify(sustained)}`);
    assert.equal(sustained.error.code, 'permission_denied', `${variant}: ${JSON.stringify(sustained.error)}`);
    assert.equal(sustained.error.executed, false, variant);
    assert.equal(sustained.error.details?.reason, 'probe-identity-changed', `${variant}: ${JSON.stringify(sustained.error)}`);
    assert.equal(harness.created.length, 0, `${variant}: 仅改变定位路径/别名不得绕过原身份约束`);
    assertCleanReservation(harness.debugTools, `${variant}-sustained`);

    const rediscovered = await discover();
    assert.equal(rediscovered.ok, true, `${variant}: ${JSON.stringify(rediscovered)}`);
    assert.equal(rediscovered.value.enumeration.matched, 1, variant);
    const opened = await open(`win-pnp-${variant}-rediscovered`);
    assert.equal(opened.ok, true, `${variant}: ${JSON.stringify(opened)}`);
    assert.equal(harness.created.length, 1, variant);
    assert.equal(harness.created[0].expectedSerial, MAC, variant);
    assert.equal(harness.created[0].adapterSerial, MAC, variant);
    if (variant === 'case-path') {
      assert.equal(harness.created[0].probe.rawProbe.probeRef, 'usb-serial:com20');
    }
    const close = await harness.call('debug.session', {
      action: 'close',
      sessionId: opened.value.session.sessionId,
      generation: opened.value.session.generation,
      reason: `win-pnp-${variant}-close`,
    });
    assert.equal(close.ok, true, `${variant}: ${JSON.stringify(close)}`);
    assertCleanReservation(harness.debugTools, `${variant}-closed`);
  }

  let current = makeRecord();
  const harness = makeHarness(t, { pnpQuery: async () => [current] });
  assert.equal((await harness.call('debug.session', { action: 'probes' })).value.enumeration.matched, 1);
  current = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
  const requestAlias = await harness.call('debug.session', openParams('win-pnp-request-alias-drift', {
    probeRef: 'usb-serial:com20',
  }));
  assert.equal(requestAlias.ok, false, JSON.stringify(requestAlias));
  assert.equal(requestAlias.error.code, 'permission_denied');
  assert.equal(requestAlias.error.details?.reason, 'probe-identity-changed', JSON.stringify(requestAlias.error));
  assert.equal(harness.created.length, 0, '仅请求侧 Windows 端口别名不得绕过身份复核');
  assertCleanReservation(harness.debugTools, 'request alias drift');
});

test('Windows PnP: restored original identity auto-recovers without extra discovery and first connect stays allowed', async (t) => {
  const firstConnect = makeHarness(t, { pnpQuery: async () => [makeRecord()] });
  const openedFirst = await firstConnect.call('debug.session', openParams('win-pnp-first-connect'));
  assert.equal(openedFirst.ok, true, JSON.stringify(openedFirst));
  assert.equal(firstConnect.created.length, 1);
  assert.equal(firstConnect.created[0].expectedSerial, MAC);
  const firstClose = await firstConnect.call('debug.session', {
    action: 'close',
    sessionId: openedFirst.value.session.sessionId,
    generation: openedFirst.value.session.generation,
    reason: 'win-pnp-first-connect-close',
  });
  assert.equal(firstClose.ok, true, JSON.stringify(firstClose));
  assertCleanReservation(firstConnect.debugTools, 'first connect closed');

  let current = makeRecord();
  const ports = [makePort()];
  const harness = makeHarness(t, {
    ports: () => ports.map((port) => clone(port)),
    pnpQuery: async () => [current],
  });
  const discover = () => harness.call('debug.session', { action: 'probes' });
  const open = (requestId) => harness.call('debug.session', openParams(requestId, {
    probeRef: `usb-serial:${ports[0].path}`,
  }));
  assert.equal((await discover()).value.enumeration.matched, 1);

  current = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
  const rejected = await open('win-pnp-auto-recover-rejected');
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.error.details?.reason, 'probe-identity-changed', JSON.stringify(rejected.error));
  assert.equal(harness.created.length, 0);
  assertCleanReservation(harness.debugTools, 'auto recover rejected');

  current = makeRecord();
  ports[0].path = 'com20';
  const recovered = await open('win-pnp-auto-recover-alias');
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(harness.created.length, 1, '恢复原身份并仅改端口别名时无需额外 probes 即可自动恢复');
  assert.equal(harness.created[0].expectedSerial, MAC);
  assert.equal(harness.created[0].adapterSerial, MAC);
  const closeRecovered = await harness.call('debug.session', {
    action: 'close',
    sessionId: recovered.value.session.sessionId,
    generation: recovered.value.session.generation,
    reason: 'win-pnp-auto-recover-alias-close',
  });
  assert.equal(closeRecovered.ok, true, JSON.stringify(closeRecovered));
  assertCleanReservation(harness.debugTools, 'auto recover alias closed');

  current = makeRecord();
  ports[0].path = 'COM20';
  assert.equal((await discover()).value.enumeration.matched, 1);
  current = makeRecord({ busRelations: [SERIAL_INTERFACE_ID] });
  const missing = await discover();
  assert.equal(missing.ok, true, JSON.stringify(missing));
  assert.equal(missing.value.enumeration.matched, 0);
  assert.equal(missing.value.enumeration.errors[0].reason, 'jtag-interface-missing');
  current = makeRecord();
  const recoveredAfterMissing = await open('win-pnp-auto-recover-after-missing');
  assert.equal(recoveredAfterMissing.ok, true, JSON.stringify(recoveredAfterMissing));
  assert.equal(harness.created.length, 2, '失败扫描后恢复原身份仍可自动恢复，无需额外 probes');
  assert.equal(harness.created[1].expectedSerial, MAC);
  const closeAfterMissing = await harness.call('debug.session', {
    action: 'close',
    sessionId: recoveredAfterMissing.value.session.sessionId,
    generation: recoveredAfterMissing.value.session.generation,
    reason: 'win-pnp-auto-recover-after-missing-close',
  });
  assert.equal(closeAfterMissing.ok, true, JSON.stringify(closeAfterMissing));
  assertCleanReservation(harness.debugTools, 'auto recover after missing closed');
});

test('Windows PnP: mixed port alias spellings share one conflict equivalence class before incomplete filtering', async (t) => {
  const altFragment = '7&ABCDEF01&0&0000';
  const altInterface = SERIAL_INTERFACE_ID.replace('7&1B84EADD&0&0000', altFragment);
  const altJtag = JTAG_INTERFACE_ID.replace('1B84EADD', 'ABCDEF01');
  const otherMac = 'AA:BB:CC:DD:EE:FF';
  const aliasPaths = ['COM20', 'com20', String.raw`\\.\COM20`, String.raw`\\?\COM20`];
  const conflictRecord = makeRecord({
    interfaceId: altInterface,
    serialInterfaceId: altInterface,
    jtagInterfaceId: altJtag,
    parentMac: otherMac,
  });
  const cleanRecord = makeRecord({
    interfaceId: altInterface,
    serialInterfaceId: altInterface,
    jtagInterfaceId: altJtag,
    parentMac: otherMac,
    busRelations: [altInterface],
  });

  for (let i = 0; i < aliasPaths.length; i += 1) {
    for (let j = 0; j < aliasPaths.length; j += 1) {
      if (i === j) continue;
      const firstPath = aliasPaths[i];
      const secondPath = aliasPaths[j];
      for (const mode of ['partial', 'full']) {
        const label = `${mode}:${firstPath}+${secondPath}`;
        const ports = [
          makePort({ path: firstPath }),
          makePort({ path: secondPath, serialNumber: altFragment, pnpId: altInterface }),
        ];
        const harness = makeHarness(t, {
          ports: () => ports.map((port) => clone(port)),
          pnpQuery: async () => [makeRecord(), mode === 'partial' ? cleanRecord : conflictRecord],
        });
        const probes = await harness.call('debug.session', { action: 'probes' });
        assert.equal(probes.ok, true, `${label}: ${JSON.stringify(probes)}`);
        assert.equal(probes.value.enumeration.matched, 0, `${label}: 同冲突等价类不得产生可连接探针`);
        const errors = probes.value.enumeration.errors.map((entry) => entry.reason);
        assert.ok(errors.includes('duplicate-port-path'), `${label}: ${JSON.stringify(errors)}`);
        if (mode === 'partial') {
          assert.ok(errors.includes('jtag-interface-missing'), `${label}: 过滤前仍保留缺接口证据`);
        }
        const rejected = await harness.call('debug.session', openParams(`win-pnp-alias-${i}-${j}-${mode}`));
        assert.equal(rejected.ok, false, `${label}: ${JSON.stringify(rejected)}`);
        assert.equal(rejected.error.details?.reason, 'probe-ref-not-found', `${label}: ${JSON.stringify(rejected.error)}`);
        assert.equal(harness.created.length, 0, `${label}: 零适配器`);
        assertCleanReservation(harness.debugTools, label);
      }
    }
  }

  const independentMac = '11:22:33:44:55:77';
  const independentInterface = 'USB\\VID_303A&PID_1001&MI_00\\7&4B84EADD&0&0000';
  const independentJtag = 'USB\\VID_303A&PID_1001&MI_02\\7&4B84EADD&0&0002';
  for (let i = 0; i < aliasPaths.length; i += 1) {
    const firstPath = aliasPaths[i];
    for (const requestAlias of aliasPaths) {
      const label = `single-alias:${firstPath}->${requestAlias}`;
      const harness = makeHarness(t, {
        ports: [makePort({ path: firstPath })],
      });
      const probes = await harness.call('debug.session', { action: 'probes' });
      assert.equal(probes.ok, true, `${label}: ${JSON.stringify(probes)}`);
      assert.equal(probes.value.enumeration.matched, 1, label);
      assert.equal(probes.value.probes[0].probeRef, `usb-serial:${firstPath}`, label);
      const opened = await harness.call('debug.session', openParams(`win-pnp-single-${i}-${requestAlias}`, {
        probeRef: `usb-serial:${requestAlias}`,
      }));
      assert.equal(opened.ok, true, `${label}: ${JSON.stringify(opened)}`);
      assert.equal(harness.created.length, 1, label);
      assert.equal(harness.created[0].adapterSerial, MAC, label);
      const close = await harness.call('debug.session', {
        action: 'close',
        sessionId: opened.value.session.sessionId,
        generation: opened.value.session.generation,
        reason: `win-pnp-single-${i}-close`,
      });
      assert.equal(close.ok, true, `${label}: ${JSON.stringify(close)}`);
      assertCleanReservation(harness.debugTools, `${label}-closed`);
    }
  }

  const independentHarness = makeHarness(t, {
    ports: [
      makePort({ path: String.raw`\\.\COM20` }),
      makePort({ path: 'COM21', serialNumber: '7&4B84EADD&0&0000', pnpId: independentInterface }),
    ],
    pnpQuery: async () => [
      makeRecord(),
      makeRecord({
        interfaceId: independentInterface,
        serialInterfaceId: independentInterface,
        jtagInterfaceId: independentJtag,
        parentMac: independentMac,
      }),
    ],
  });
  const independentProbes = await independentHarness.call('debug.session', { action: 'probes' });
  assert.equal(independentProbes.ok, true, JSON.stringify(independentProbes));
  assert.equal(independentProbes.value.enumeration.matched, 2, '同别名等价类内两条独立设备均可用');
  const independentOpen = await independentHarness.call('debug.session', openParams('win-pnp-alias-independent', {
    deviceRef: `esp32s3:${independentMac}`,
    probeRef: 'usb-serial:COM21',
  }));
  assert.equal(independentOpen.ok, true, JSON.stringify(independentOpen));
  assert.equal(independentHarness.created.length, 1);
  assert.equal(independentHarness.created[0].expectedSerial, independentMac);
  assert.equal(independentHarness.created[0].adapterSerial, independentMac);
  const independentClose = await independentHarness.call('debug.session', {
    action: 'close',
    sessionId: independentOpen.value.session.sessionId,
    generation: independentOpen.value.session.generation,
    reason: 'win-pnp-alias-independent-close',
  });
  assert.equal(independentClose.ok, true, JSON.stringify(independentClose));
  assertCleanReservation(independentHarness.debugTools, 'independent alias closed');
});

const projectDeviceAuthorizer = (allowByProject) => {
  const base = createControlAuthorizer({ now: () => T0 });
  return {
    authorize(request) {
      const allowed = allowByProject[request?.scope?.projectKey];
      if (!(allowed instanceof Set) || !allowed.has(request?.deviceId)) {
        return { ok: false, reason: 'grant-action-mismatch' };
      }
      return base.authorize(request);
    },
    revoke: (...args) => base.revoke(...args),
    isRevoked: (...args) => base.isRevoked(...args),
    isExpired: (...args) => base.isExpired(...args),
    stats: () => base.stats(),
    canRegisterOwnedHalt: (...args) => base.canRegisterOwnedHalt(...args),
    registerOwnedHalt: (...args) => base.registerOwnedHalt(...args),
    hasOwnedHalt: (...args) => base.hasOwnedHalt(...args),
    releaseOwnedHalt: (...args) => base.releaseOwnedHalt(...args),
  };
};

test('ADV-001: error candidates redact COM/PnP locators per project while authorized targets keep details', async (t) => {
  const macB = 'AA:BB:CC:DD:EE:02';
  const errorMacB = 'AA:BB:CC:DD:EE:03';
  const interfaceB = 'USB\\VID_303A&PID_1001&MI_00\\7&2B84EADD&0&0000';
  const jtagB = 'USB\\VID_303A&PID_1001&MI_02\\7&2B84EADD&0&0002';
  const errorFragment = '7&5B84EADD&0&0000';
  const errorInterfaceB = `USB\\VID_303A&PID_1001&MI_00\\${errorFragment}`;
  const errorJtagB = 'USB\\VID_303A&PID_1001&MI_02\\7&5B84EADD&0&0002';
  const unknownFragment = '7&6B84EADD&0&0000';
  const portB = makePort({
    path: 'COM21',
    serialNumber: '7&2B84EADD&0&0000',
    pnpId: interfaceB,
    friendlyName: 'USB 串行设备 (COM21)',
  });
  const errorPortB = makePort({
    path: 'COM22',
    serialNumber: errorFragment,
    pnpId: errorInterfaceB,
    friendlyName: 'USB 串行设备 (COM22)',
  });
  const unknownPort = makePort({
    path: 'COM23',
    serialNumber: unknownFragment,
    pnpId: undefined,
    friendlyName: 'USB 串行设备 (COM23)',
  });
  const recordB = makeRecord({
    interfaceId: interfaceB,
    serialInterfaceId: interfaceB,
    jtagInterfaceId: jtagB,
    parentMac: macB,
  });
  const errorRecordB = makeRecord({
    interfaceId: errorInterfaceB,
    serialInterfaceId: errorInterfaceB,
    jtagInterfaceId: errorJtagB,
    parentMac: errorMacB,
    busRelations: [errorInterfaceB],
  });
  const authorizer = projectDeviceAuthorizer({
    [PROJECT]: new Set([`esp32s3:${MAC}`]),
    [PROJECT_B]: new Set([`esp32s3:${macB}`, `esp32s3:${errorMacB}`]),
  });
  const harness = makeHarness(t, {
    ports: [makePort(), portB, errorPortB, unknownPort],
    pnpQuery: async () => [clone(FIXTURE_RECORDS[0]), recordB, errorRecordB],
    controlAuthorizer: authorizer,
  });
  const tokenB = harness.harness.clients.register({ kind: 'mcp', projectKey: PROJECT_B }).token;
  const secretsOfA = [MAC, PARENT_ID, SERIAL_INTERFACE_ID, 'COM20'];
  const secretsOfB = [macB, `USB\\VID_303A&PID_1001\\${macB}`, interfaceB, jtagB, 'COM21'];
  const errorSecrets = ['COM22', errorInterfaceB, errorJtagB, errorFragment, 'COM23', unknownFragment, errorMacB];

  const probesA = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probesA.ok, true, JSON.stringify(probesA));
  assert.equal(probesA.value.probes.length, 1);
  assert.equal(probesA.value.probes[0].probeRef, 'usb-serial:COM20');
  assert.equal(probesA.value.probes[0].mac, MAC);
  assert.equal(probesA.value.probes[0].pnpId, SERIAL_INTERFACE_ID);
  assert.equal(probesA.value.probes[0].parentPnpId, PARENT_ID);
  assert.equal(probesA.value.enumeration.matched, 2);
  assert.equal(probesA.value.enumeration.authorized, 1);
  assert.equal(probesA.value.enumeration.unauthorized, 1);
  assert.equal(probesA.value.enumeration.unrecognized, 2);
  assert.deepEqual(probesA.value.enumeration.unauthorizedProbes, []);
  assert.equal(probesA.value.enumeration.errors.length, 2);
  for (const entry of probesA.value.enumeration.errors) {
    assert.deepEqual(Object.keys(entry).sort(), ['code', 'reason']);
  }
  const bodyA = JSON.stringify(probesA);
  for (const secret of [...secretsOfB, ...errorSecrets]) {
    assert.equal(bodyA.includes(secret), false, `project-a probes 不得泄露 ${secret}`);
  }

  const probesB = await harness.callFor(tokenB, PROJECT_B, 'debug.session', { action: 'probes' });
  assert.equal(probesB.ok, true, JSON.stringify(probesB));
  assert.equal(probesB.value.probes.length, 1);
  assert.equal(probesB.value.probes[0].probeRef, 'usb-serial:COM21');
  assert.equal(probesB.value.probes[0].mac, macB);
  assert.equal(probesB.value.probes[0].pnpId, interfaceB);
  assert.equal(probesB.value.enumeration.matched, 2);
  assert.equal(probesB.value.enumeration.authorized, 1);
  assert.equal(probesB.value.enumeration.unauthorized, 1);
  assert.equal(probesB.value.enumeration.unrecognized, 2);
  assert.deepEqual(probesB.value.enumeration.unauthorizedProbes, []);
  assert.equal(probesB.value.enumeration.errors.length, 2);
  const ownedErrorB = probesB.value.enumeration.errors.find((entry) => entry.reason === 'jtag-interface-missing');
  assert.ok(ownedErrorB, JSON.stringify(probesB.value.enumeration.errors));
  assert.equal(ownedErrorB.code, 'probe-interface-missing');
  assert.equal(ownedErrorB.path, 'COM22', '本项目已授权目标保留必要定位明细');
  assert.equal(ownedErrorB.interfaceInstanceId, errorInterfaceB);
  const unknownErrorB = probesB.value.enumeration.errors.find((entry) => entry.reason === 'pnp-interface-id-missing');
  assert.deepEqual(unknownErrorB, { code: 'probe-identity-incomplete', reason: 'pnp-interface-id-missing' });
  const bodyB = JSON.stringify(probesB);
  for (const secret of [...secretsOfA, 'COM23', unknownFragment]) {
    assert.equal(bodyB.includes(secret), false, `project-b probes 不得泄露 ${secret}`);
  }

  for (const [label, probeRef, forbidden] of [
    ['foreign-valid', 'usb-serial:COM21', [...secretsOfB, ...errorSecrets]],
    ['foreign-error', 'usb-serial:COM22', [...errorSecrets, interfaceB, jtagB, 'COM21']],
    ['unknown-identity', 'usb-serial:COM23', [...errorSecrets, interfaceB, 'COM21']],
  ]) {
    const miss = await harness.call('debug.session', openParams(`adv-001-open-${label}`, {
      deviceRef: `esp32s3:${MAC}`,
      probeRef,
    }));
    assert.equal(miss.ok, false, `${label}: ${JSON.stringify(miss)}`);
    assert.equal(miss.error.code, 'permission_denied', label);
    assert.equal(miss.error.details?.reason, 'probe-ref-not-found', `${label}: ${JSON.stringify(miss.error)}`);
    assert.equal(miss.error.details?.enumerated, 1, label);
    assert.equal(Object.hasOwn(miss.error.details ?? {}, 'probeRef'), false, `${label}: 不得回显 probeRef`);
    for (const entry of miss.error.details?.enumerationErrors ?? []) {
      assert.deepEqual(Object.keys(entry).sort(), ['code', 'reason'], `${label}: ${JSON.stringify(entry)}`);
    }
    const body = JSON.stringify(miss);
    for (const secret of forbidden) {
      assert.equal(body.includes(secret), false, `${label}: open 未命中不得泄露 ${secret}`);
    }
  }
  const missB = await harness.callFor(tokenB, PROJECT_B, 'debug.session', openParams('adv-001-open-b-foreign-a', {
    deviceRef: `esp32s3:${macB}`,
    probeRef: 'usb-serial:COM20',
  }));
  assert.equal(missB.ok, false, JSON.stringify(missB));
  assert.equal(missB.error.code, 'permission_denied');
  assert.equal(missB.error.details?.reason, 'probe-ref-not-found', JSON.stringify(missB.error));
  assert.equal(missB.error.details?.enumerated, 1);
  assert.equal(Object.hasOwn(missB.error.details ?? {}, 'probeRef'), false);
  const missBErrors = missB.error.details?.enumerationErrors ?? [];
  const missBOwned = missBErrors.find((entry) => entry.reason === 'jtag-interface-missing');
  assert.equal(missBOwned?.path, 'COM22', 'project-b 已授权候选在 open 未命中仍保留必要明细');
  assert.equal(missBOwned?.interfaceInstanceId, errorInterfaceB);
  assert.deepEqual(
    missBErrors.find((entry) => entry.reason === 'pnp-interface-id-missing'),
    { code: 'probe-identity-incomplete', reason: 'pnp-interface-id-missing' },
  );
  const missBBody = JSON.stringify(missB);
  for (const secret of [...secretsOfA, 'COM23', unknownFragment]) {
    assert.equal(missBBody.includes(secret), false, `project-b open 未命中不得泄露 ${secret}`);
  }
  assert.equal(harness.created.length, 0, '未命中 open 不得构造适配器');
  assertCleanReservation(harness.debugTools, 'adv-001 open misses');
});

test('ADV-001: redacted timeout diagnostics remain visible without candidate locators', async (t) => {
  const harness = makeHarness(t, {
    pnpQueryTimeoutMs: 25,
    pnpQuery: async () => new Promise(() => {}),
  });
  const diagnostics = ['timeoutMs', 'stage', 'stageDescription', 'retryable'];
  const expectedKeys = ['code', 'reason', ...diagnostics].sort();
  const assertTimeoutDiagnostics = (entry, label) => {
    assert.deepEqual(Object.keys(entry ?? {}).sort(), expectedKeys, `${label}: ${JSON.stringify(entry)}`);
    assert.equal(entry.code, 'probe-pnp-query-failed', label);
    assert.equal(entry.reason, 'pnp-query-timeout', label);
    assert.equal(entry.timeoutMs, 25, label);
    assert.equal(entry.stage, 'windows-pnp-query', label);
    assert.match(entry.stageDescription ?? '', /Get-PnpDeviceProperty/, label);
    assert.equal(entry.retryable, true, label);
    for (const locator of ['path', 'interfaceInstanceId', 'message']) {
      assert.equal(Object.hasOwn(entry, locator), false, `${label}: 脱敏后不得保留 ${locator}`);
    }
  };

  const probes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.state, 'no-probe');
  assert.equal(probes.value.enumeration.reason, 'enumeration-failed');
  assert.equal(probes.value.enumeration.errors.length, 1);
  assertTimeoutDiagnostics(probes.value.enumeration.errors[0], 'probes');
  const probesBody = JSON.stringify(probes);
  for (const secret of ['COM20', SERIAL_INTERFACE_ID, JTAG_INTERFACE_ID, PARENT_ID]) {
    assert.equal(probesBody.includes(secret), false, `probes 超时脱敏不得泄露 ${secret}`);
  }

  const miss = await harness.call('debug.session', openParams('adv-001-timeout-open-miss'));
  assert.equal(miss.ok, false, JSON.stringify(miss));
  assert.equal(miss.error.code, 'permission_denied');
  assert.equal(miss.error.details?.reason, 'probe-ref-not-found');
  assert.equal(miss.error.details?.enumerated, 0);
  assert.equal(Object.hasOwn(miss.error.details ?? {}, 'probeRef'), false);
  const missErrors = miss.error.details?.enumerationErrors ?? [];
  assert.equal(missErrors.length, 1);
  assertTimeoutDiagnostics(missErrors[0], 'open-miss');
  const missBody = JSON.stringify(miss);
  for (const secret of ['COM20', SERIAL_INTERFACE_ID, JTAG_INTERFACE_ID, PARENT_ID]) {
    assert.equal(missBody.includes(secret), false, `open 超时脱敏不得泄露 ${secret}`);
  }
  assert.equal(harness.created.length, 0, '超时脱敏零适配器');
  assertCleanReservation(harness.debugTools, 'ADV-001 超时脱敏');
});

test('ADV-001: exists!==true PnP records never authorize locator details through identity gate', async (t) => {
  const staleSource = clone(FIXTURE_RECORDS[0]);
  const missingExists = clone(staleSource);
  delete missingExists.exists;
  const variants = [
    ['exists-false', { ...staleSource, exists: false }],
    ['exists-missing', missingExists],
  ];
  for (const [label, record] of variants) {
    const harness = makeHarness(t, {
      pnpQuery: async () => [clone(record)],
    });
    const probes = await harness.call('debug.session', { action: 'probes' });
    assert.equal(probes.ok, true, `${label}: ${JSON.stringify(probes)}`);
    assert.equal(probes.value.enumeration.matched, 0, label);
    assert.equal(probes.value.enumeration.unrecognized, 1, label);
    assert.equal(probes.value.enumeration.state, 'no-probe', label);
    assert.equal(probes.value.enumeration.authorized, 0, label);
    assert.deepEqual(probes.value.enumeration.unauthorizedProbes, [], label);
    assert.equal(probes.value.enumeration.errors.length, 1, label);
    const error = probes.value.enumeration.errors[0];
    assert.equal(error.code, 'probe-interface-missing', label);
    assert.equal(error.reason, 'interface-not-present', label);
    assert.deepEqual(
      Object.keys(error).sort(),
      ['code', 'reason'],
      `${label}: 未在线记录即使父 MAC 已授权也不得放行定位器明细`,
    );
    for (const secret of ['COM20', SERIAL_INTERFACE_ID, JTAG_INTERFACE_ID, PARENT_ID]) {
      assert.equal(JSON.stringify(probes).includes(secret), false, `${label}: probes 不得泄露 ${secret}`);
    }

    const miss = await harness.call('debug.session', openParams(`adv-001-${label}-open-miss`));
    assert.equal(miss.ok, false, `${label}: ${JSON.stringify(miss)}`);
    assert.equal(miss.error.code, 'disconnected', label);
    assert.equal(miss.error.details?.reason, 'device-unplugged', label);
    assert.equal(miss.error.details?.offline, true, label);
    assert.equal(miss.error.details?.probeStatus?.present, false, label);
    assert.equal(miss.error.details?.probeStatus?.state, 'offline', label);
    assert.equal(miss.error.details?.enumerated, 0, label);
    assert.equal(miss.error.executed, false, label);
    assert.equal(miss.executed, false, label);
    assert.equal(miss.outcome, 'not-executed', label);
    assert.equal(Object.hasOwn(miss.error.details ?? {}, 'probeRef'), false, label);
    const missErrors = miss.error.details?.enumerationErrors ?? [];
    assert.equal(missErrors.length, 1, label);
    assert.equal(missErrors[0].code, 'probe-interface-missing', label);
    assert.equal(missErrors[0].reason, 'interface-not-present', label);
    assert.deepEqual(
      Object.keys(missErrors[0]).sort(),
      ['code', 'reason'],
      `${label}: open 未命中不得凭 identityMacs 授信放行定位器明细`,
    );
    for (const secret of ['COM20', SERIAL_INTERFACE_ID, JTAG_INTERFACE_ID, PARENT_ID]) {
      assert.equal(JSON.stringify(miss).includes(secret), false, `${label}: open 不得泄露 ${secret}`);
    }
    assert.equal(harness.created.length, 0, `${label}: 零适配器`);
    assertCleanReservation(harness.debugTools, `ADV-001 ${label}`);
  }
});

test('ADV-001: board-swap parent mismatch redacts stale interface locators on probes and open miss', async (t) => {
  const oldFragment = '7&0000OLD&0&0000';
  const oldInterfaceId = `USB\\VID_303A&PID_1001&MI_00\\${oldFragment}`;
  const authorizer = projectDeviceAuthorizer({
    [PROJECT]: new Set([`esp32s3:${MAC}`]),
  });
  const harness = makeHarness(t, {
    ports: [makePort({ serialNumber: oldFragment, pnpId: oldInterfaceId })],
    pnpQuery: async () => [makeRecord({
      interfaceId: oldInterfaceId,
      serialInterfaceId: SERIAL_INTERFACE_ID,
      jtagInterfaceId: JTAG_INTERFACE_ID,
    })],
    controlAuthorizer: authorizer,
  });
  const staleSecrets = [
    'COM20',
    oldInterfaceId,
    oldFragment,
    SERIAL_INTERFACE_ID,
    JTAG_INTERFACE_ID,
    PARENT_ID,
  ];
  const assertRedacted = (entry, label) => {
    assert.equal(entry?.code, 'probe-parent-mismatch', `${label}: ${JSON.stringify(entry)}`);
    assert.equal(entry?.reason, 'interface-not-in-parent-bus-relations', label);
    assert.deepEqual(
      Object.keys(entry ?? {}).sort(),
      ['code', 'reason'],
      `${label}: 换板父子归属矛盾仅保留 code/reason`,
    );
    for (const locator of ['path', 'interfaceInstanceId', 'message']) {
      assert.equal(Object.hasOwn(entry ?? {}, locator), false, `${label}: 不得保留 ${locator}`);
    }
  };

  const probes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.state, 'no-probe');
  assert.equal(probes.value.enumeration.matched, 0);
  assert.equal(probes.value.enumeration.unrecognized, 1);
  assert.equal(probes.value.enumeration.authorized, 0);
  assert.deepEqual(probes.value.enumeration.unauthorizedProbes, []);
  assert.equal(probes.value.enumeration.errors.length, 1);
  assertRedacted(probes.value.enumeration.errors[0], 'probes');
  const probesBody = JSON.stringify(probes);
  for (const secret of staleSecrets) {
    assert.equal(probesBody.includes(secret), false, `probes 换板脱敏不得泄露 ${secret}`);
  }

  const miss = await harness.call('debug.session', openParams('adv-001-board-swap-open-miss'));
  assert.equal(miss.ok, false, JSON.stringify(miss));
  assert.equal(miss.error.code, 'permission_denied');
  assert.equal(miss.error.details?.reason, 'probe-ref-not-found', JSON.stringify(miss.error));
  assert.equal(miss.error.details?.enumerated, 0);
  assert.equal(Object.hasOwn(miss.error.details ?? {}, 'probeRef'), false);
  const missErrors = miss.error.details?.enumerationErrors ?? [];
  assert.equal(missErrors.length, 1);
  assertRedacted(missErrors[0], 'open-miss');
  const missBody = JSON.stringify(miss);
  for (const secret of staleSecrets) {
    assert.equal(missBody.includes(secret), false, `open 未命中换板脱敏不得泄露 ${secret}`);
  }
  assert.equal(harness.created.length, 0, '换板未命中 open 不得构造适配器');
  assertCleanReservation(harness.debugTools, 'ADV-001 board swap');
});

test('ADV-001 + timeout budget: invalid config is redacted like other error candidates while timeout diagnostics stay intact', async (t) => {
  const invalidHarness = makeHarness(t, {
    env: { [WINDOWS_PNP_QUERY_TIMEOUT_ENV]: String(WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS + 1) },
    pnpQuery: async () => { throw new Error('query must not start'); },
  });
  const expectedKeys = ['code', 'maxTimeoutMs', 'reason', 'retryable', 'source'].sort();
  const assertConfigDiagnostic = (entry, label) => {
    assert.deepEqual(Object.keys(entry ?? {}).sort(), expectedKeys, `${label}: ${JSON.stringify(entry)}`);
    assert.equal(entry.code, WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE, label);
    assert.equal(entry.reason, WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE, label);
    assert.equal(entry.retryable, false, label);
    assert.equal(entry.source, WINDOWS_PNP_QUERY_TIMEOUT_ENV, label);
    assert.equal(entry.maxTimeoutMs, WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS, label);
    for (const locator of ['path', 'interfaceInstanceId', 'message']) {
      assert.equal(Object.hasOwn(entry, locator), false, `${label}: 配置错误脱敏不得保留 ${locator}`);
    }
  };
  const probes = await invalidHarness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.state, 'no-probe');
  assert.equal(probes.value.enumeration.reason, 'enumeration-failed');
  assert.equal(probes.value.enumeration.errors.length, 1);
  assertConfigDiagnostic(probes.value.enumeration.errors[0], 'probes');
  const probesBody = JSON.stringify(probes);
  for (const secret of ['COM20', SERIAL_INTERFACE_ID, JTAG_INTERFACE_ID, PARENT_ID]) {
    assert.equal(probesBody.includes(secret), false, `配置错误脱敏不得泄露 ${secret}`);
  }

  const miss = await invalidHarness.call('debug.session', openParams('adv-001-config-open-miss'));
  assert.equal(miss.ok, false, JSON.stringify(miss));
  assert.equal(miss.error.code, 'permission_denied');
  assert.equal(miss.error.details?.reason, 'probe-ref-not-found');
  assert.equal(miss.error.details?.enumerated, 0);
  const missErrors = miss.error.details?.enumerationErrors ?? [];
  assert.equal(missErrors.length, 1);
  assertConfigDiagnostic(missErrors[0], 'open-miss');
  assert.equal(JSON.stringify(miss).includes('COM20'), false, '配置错误 open 未命中不得泄露候选定位器');
  assert.equal(invalidHarness.pnpCalls.length, 0, '配置错误不得启动查询');
  assert.equal(invalidHarness.created.length, 0, '配置错误零适配器');
  assertCleanReservation(invalidHarness.debugTools, 'ADV-001 config error');

  const timeoutHarness = makeHarness(t, {
    pnpQueryTimeoutMs: 25,
    pnpQuery: async () => new Promise(() => {}),
  });
  const timeoutProbes = await timeoutHarness.call('debug.session', { action: 'probes' });
  assert.equal(timeoutProbes.value.enumeration.errors.length, 1);
  assert.deepEqual(
    Object.keys(timeoutProbes.value.enumeration.errors[0]).sort(),
    ['code', 'reason', 'retryable', 'stage', 'stageDescription', 'timeoutMs'],
    '超时诊断字段仍完整保留，不混入配置诊断字段',
  );
  assert.equal(timeoutProbes.value.enumeration.errors[0].reason, 'pnp-query-timeout');
  assert.equal(timeoutProbes.value.enumeration.errors[0].timeoutMs, 25);
  assert.equal(timeoutProbes.value.enumeration.errors[0].retryable, true);
});

test('ADV-002 rework: PnP-confirmed absence invalidates discovery selection and same requestId open retries after reinsert', async (t) => {
  let current = makeRecord();
  const harness = makeHarness(t, { pnpQuery: async () => [clone(current)] });
  const discover = await harness.call('debug.session', { action: 'probes' });
  assert.equal(discover.ok, true, JSON.stringify(discover));
  assert.equal(discover.value.enumeration.matched, 1);
  assert.equal(harness.debugTools.stats().discoveredSelections, 1, '成功发现后存在目标选择缓存');

  current = makeRecord({ exists: false });
  const callsBeforeAbsentOpen = harness.pnpCalls.length;
  const requestId = 'adv-002-pnp-absent-retry';
  const absentParams = openParams(requestId);
  const miss = await harness.call('debug.session', absentParams);
  assert.equal(miss.ok, false, JSON.stringify(miss));
  assert.equal(miss.error.code, 'disconnected', JSON.stringify(miss.error));
  assert.equal(miss.error.details?.reason, 'device-unplugged', JSON.stringify(miss.error));
  assert.equal(miss.error.details?.offline, true, JSON.stringify(miss.error));
  assert.equal(miss.error.details?.probeStatus?.present, false, JSON.stringify(miss.error));
  assert.equal(miss.error.details?.probeStatus?.state, 'offline', JSON.stringify(miss.error));
  assert.equal(miss.error.details?.enumerated, 0, JSON.stringify(miss.error));
  assert.equal(Object.hasOwn(miss.error.details ?? {}, 'probeRef'), false, 'PnP 缺席离线拒绝仍不回显定位器');
  assert.equal(miss.error.executed, false);
  assert.equal(miss.executed, false);
  assert.equal(miss.outcome, 'not-executed');
  assert.ok(harness.pnpCalls.length > callsBeforeAbsentOpen, '缺席预检实际调用 PnP 枚举');
  assert.equal(harness.debugTools.stats().discoveredSelections, 0, '确认缺席后该调用方活动选择失效');
  assert.equal(harness.created.length, 0, '缺席拒绝零适配器');
  assertCleanReservation(harness.debugTools, 'adv-002 pnp absent rejection');
  for (const secret of ['COM20', SERIAL_INTERFACE_ID, JTAG_INTERFACE_ID, PARENT_ID]) {
    assert.equal(JSON.stringify(miss).includes(secret), false, `PnP 缺席离线拒绝不得泄露 ${secret}`);
  }

  // 失效后的原身份约束仍保留：同 MAC 换 container 必须继续拒绝，直到重新发现。
  current = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
  const staleIdentity = await harness.call('debug.session', openParams('adv-002-pnp-absent-stale-identity'));
  assert.equal(staleIdentity.ok, false, JSON.stringify(staleIdentity));
  assert.equal(staleIdentity.error.code, 'permission_denied', JSON.stringify(staleIdentity.error));
  assert.equal(staleIdentity.error.details?.reason, 'probe-identity-changed', JSON.stringify(staleIdentity.error));
  assert.equal(harness.created.length, 0, '缺席失效不得放行陈旧身份');
  assertCleanReservation(harness.debugTools, 'adv-002 pnp absent stale identity');

  // 缺席失效不得放宽换板拒绝：确认缺席后同端口出现新 MAC，旧目标仍必须拒绝。
  const swappedMac = 'AA:BB:CC:DD:EE:77';
  current = makeRecord({ parentMac: swappedMac });
  const swapped = await harness.call('debug.session', openParams('adv-002-pnp-swap-after-absent'));
  assert.equal(swapped.ok, false, JSON.stringify(swapped));
  assert.equal(swapped.error.code, 'permission_denied', JSON.stringify(swapped.error));
  assert.equal(swapped.error.details?.reason, 'device-mismatch', JSON.stringify(swapped.error));
  assert.equal(harness.created.length, 0, '缺席后换板仍拒绝，零适配器');
  assertCleanReservation(harness.debugTools, 'adv-002 pnp swap after absent');

  // 插回原板后，同 requestId 的 open 不得命中旧拒绝缓存，必须重新枚举并成功。
  current = makeRecord();
  const callsBeforeRetry = harness.pnpCalls.length;
  const retried = await harness.call('debug.session', absentParams);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.ok(harness.pnpCalls.length > callsBeforeRetry, '同 requestId 重试重新核实 PnP 枚举');
  assert.equal(harness.created.length, 1, '插回后同 requestId 成功创建适配器');
  assert.equal(harness.created[0].expectedSerial, MAC);
  assert.equal(harness.created[0].adapterSerial, MAC);
  const close = await harness.call('debug.session', {
    action: 'close',
    sessionId: retried.value.session.sessionId,
    generation: retried.value.session.generation,
    reason: 'adv-002-pnp-absent-retry-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(harness.debugTools, 'adv-002 pnp absent retry closed');
});

test('ADV-002 rework: absence invalidation is caller-scoped and preserves same-project stale-identity rejection', async (t) => {
  let current = makeRecord();
  const harness = makeHarness(t, { pnpQuery: async () => [clone(current)] });
  const tokenB = harness.harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;

  const discoverA = await harness.call('debug.session', { action: 'probes' });
  assert.equal(discoverA.ok, true, JSON.stringify(discoverA));
  assert.equal(discoverA.value.enumeration.matched, 1);
  assert.equal(harness.debugTools.stats().discoveredSelections, 1, 'A 发现后存在 1 条选择');

  // 同项目 B 在 PnP 确认缺席时 open，只能失效 B 自己的选择键，不得清空 A 的同项目选择。
  current = makeRecord({ exists: false });
  const missB = await harness.callFor(tokenB, PROJECT, 'debug.session', openParams('adv-002-b-absent-open'));
  assert.equal(missB.ok, false, JSON.stringify(missB));
  assert.equal(missB.error.code, 'disconnected', JSON.stringify(missB.error));
  assert.equal(missB.error.details?.reason, 'device-unplugged', JSON.stringify(missB.error));
  assert.equal(harness.created.length, 0, 'B 缺席拒绝零适配器');
  assertCleanReservation(harness.debugTools, 'adv-002 B absent open');
  assert.equal(harness.debugTools.stats().discoveredSelections, 1, 'B 缺席 open 后 A 的选择必须保留');

  // A 未重新发现即 open 同 MAC 换 container，仍必须被原身份快照拒绝。
  current = makeRecord({ containerId: '{AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE}' });
  const rejectedA = await harness.call('debug.session', openParams('adv-002-a-changed-after-b-absent'));
  assert.equal(rejectedA.ok, false, JSON.stringify(rejectedA));
  assert.equal(rejectedA.error.code, 'permission_denied', JSON.stringify(rejectedA.error));
  assert.equal(rejectedA.error.details?.reason, 'probe-identity-changed', JSON.stringify(rejectedA.error));
  assert.equal(harness.created.length, 0, 'A 未重发现不得放行陈旧身份');
  assertCleanReservation(harness.debugTools, 'adv-002 A rejected after B absence');
  assert.equal(harness.debugTools.stats().discoveredSelections, 1, '身份拒绝后 A 的选择仍保留');

  // 只有 A 成功重新发现同一（变化后的）身份后，open 才允许通过；旧失效约束被新发现替换。
  const rediscoverA = await harness.call('debug.session', { action: 'probes' });
  assert.equal(rediscoverA.ok, true, JSON.stringify(rediscoverA));
  assert.equal(rediscoverA.value.enumeration.matched, 1);
  assert.equal(harness.debugTools.stats().discoveredSelections, 1);
  const openedA = await harness.call('debug.session', openParams('adv-002-a-rediscovered-after-b-absent'));
  assert.equal(openedA.ok, true, JSON.stringify(openedA));
  assert.equal(harness.created.length, 1);
  assert.equal(harness.created[0].expectedSerial, MAC);
  const close = await harness.call('debug.session', {
    action: 'close',
    sessionId: openedA.value.session.sessionId,
    generation: openedA.value.session.generation,
    reason: 'adv-002-a-rediscovered-after-b-absent-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(harness.debugTools, 'adv-002 A rediscovered closed');
});

test('ADV-002 rework: unauthorized board identity details are redacted across open miss, busy and state refresh', async (t) => {
  const unauthorizedMac = 'AA:BB:CC:DD:EE:88';
  let current = makeRecord();
  const authorizer = projectDeviceAuthorizer({
    [PROJECT]: new Set([`esp32s3:${MAC}`]),
  });
  const harness = makeHarness(t, {
    pnpQuery: async () => [clone(current)],
    controlAuthorizer: authorizer,
  });
  const secrets = [unauthorizedMac, unauthorizedMac.toLowerCase()];
  const assertNoUnauthorizedIdentity = (value, label) => {
    const body = JSON.stringify(value);
    for (const secret of secrets) {
      assert.equal(body.includes(secret), false, `${label}: 不得泄露未授权新板 MAC ${secret}`);
    }
  };

  // 同口换成当前项目未授权的新板：probes 不应授权/回显新板。
  current = makeRecord({ parentMac: unauthorizedMac });
  const probes = await harness.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.matched, 1);
  assert.equal(probes.value.enumeration.authorized, 0);
  assertNoUnauthorizedIdentity(probes, 'probes unauthorized board');

  // open 未命中（permission_denied）的 details/link 不含未授权 MAC 或身份定位字段。
  const miss = await harness.call('debug.session', openParams('adv-002-unauth-open-miss'));
  assert.equal(miss.ok, false, JSON.stringify(miss));
  assert.equal(miss.error.code, 'permission_denied', JSON.stringify(miss.error));
  assert.equal(miss.error.details?.reason, 'probe-ref-not-found', JSON.stringify(miss.error));
  assert.equal(miss.error.details?.offline, true, JSON.stringify(miss.error));
  assert.equal(miss.error.details?.link?.state, 'offline', JSON.stringify(miss.error));
  assert.equal(miss.error.details?.link?.reason, 'identity-changed', JSON.stringify(miss.error));
  assert.equal(Object.hasOwn(miss.error.details ?? {}, 'observedMac'), false);
  assert.equal(Object.hasOwn(miss.error.details ?? {}, 'identityChanged'), false);
  assert.equal(Object.hasOwn(miss.error.details?.link ?? {}, 'observedMac'), false);
  assert.equal(Object.hasOwn(miss.error.details?.link ?? {}, 'identityChanged'), false);
  assertNoUnauthorizedIdentity(miss, 'open miss');
  assert.equal(harness.created.length, 0);
  assertCleanReservation(harness.debugTools, 'adv-002 unauthorized open miss');

  // 打开旧授权板后同口换未授权新板：busy details 与 state.link 均不得泄露新板 MAC。
  current = makeRecord();
  const opened = await harness.call('debug.session', openParams('adv-002-unauth-open-old'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(harness.created.length, 1);
  const sessionId = opened.value.session.sessionId;
  const generation = opened.value.session.generation;

  current = makeRecord({ parentMac: unauthorizedMac });
  const busy = await harness.call('debug.session', openParams('adv-002-unauth-busy'));
  assert.equal(busy.ok, false, JSON.stringify(busy));
  assert.equal(busy.error.code, 'busy', JSON.stringify(busy.error));
  assert.equal(busy.error.reference, sessionId);
  assert.equal(busy.error.details?.offline, true, JSON.stringify(busy.error));
  assert.equal(busy.error.details?.link?.reason, 'identity-changed', JSON.stringify(busy.error));
  assert.equal(Object.hasOwn(busy.error.details ?? {}, 'observedMac'), false);
  assert.equal(Object.hasOwn(busy.error.details ?? {}, 'identityChanged'), false);
  assert.equal(Object.hasOwn(busy.error.details?.link ?? {}, 'observedMac'), false);
  assert.equal(Object.hasOwn(busy.error.details?.link ?? {}, 'identityChanged'), false);
  assertNoUnauthorizedIdentity(busy, 'busy details');
  assert.equal(harness.created.length, 1, 'busy 保护不放宽');

  const refreshed = await harness.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
  assert.equal(refreshed.value.link.state, 'offline', JSON.stringify(refreshed.value.link));
  assert.equal(refreshed.value.link.reason, 'identity-changed', JSON.stringify(refreshed.value.link));
  assert.equal(Object.hasOwn(refreshed.value.link, 'observedMac'), false);
  assert.equal(Object.hasOwn(refreshed.value.link, 'identityChanged'), false);
  assertNoUnauthorizedIdentity(refreshed, 'state refresh link');
  const cached = await harness.call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(cached.ok, true, JSON.stringify(cached));
  assertNoUnauthorizedIdentity(cached, 'state cached link');

  const close = await harness.call('debug.session', {
    action: 'close',
    sessionId,
    generation,
    reason: 'adv-002-unauth-close',
  });
  assert.equal(close.ok, true, JSON.stringify(close));
  assertCleanReservation(harness.debugTools, 'adv-002 unauthorized closed');
});
