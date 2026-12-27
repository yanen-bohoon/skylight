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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { parseWindowsPnpJson, queryWindowsPnp } from '../host/debug-probe-pnp.js';
import { actionHarness } from './action-harness.mjs';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/windows-pnp-probe.json', import.meta.url));
const FAKE_OPENOCD = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
const FIXTURE_PORTS = JSON.parse(fixture.serialPortListRaw);
const FIXTURE_RECORDS = parseWindowsPnpJson(fixture.pnpQueryStdout);
const MAC = fixture.mac;
const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;
const SERIAL_INTERFACE_ID = 'USB\\VID_303A&PID_1001&MI_00\\7&1B84EADD&0&0000';
const JTAG_INTERFACE_ID = 'USB\\VID_303A&PID_1001&MI_02\\7&1B84EADD&0&0002';
const PARENT_ID = `USB\\VID_303A&PID_1001\\${MAC}`;
const CONTAINER_ID = '{11111111-2222-4333-8444-555555555555}';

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

function makeHarness(t, { platform = 'win32', ports = FIXTURE_PORTS, pnpQuery = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'skylight-win-pnp-'));
  const devices = createDeviceService({ now: () => T0 });
  const pnpCalls = [];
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
    pnpQuery: async (interfaceIds) => {
      pnpCalls.push([...interfaceIds]);
      return typeof pnpQuery === 'function' ? pnpQuery(interfaceIds) : clone(FIXTURE_RECORDS);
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
  const harness = actionHarness({ services: { devices, debugTools }, now: () => T0 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const call = (action, params = {}) => harness.dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey: PROJECT, ...withDevSessionId(params) },
      client: { kind: 'mcp', pid: 1 },
    },
    { token },
  );
  return { debugTools, pnpCalls, created, call };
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
  assert.equal(missing.value.enumeration.errors[0].path, 'COM20');
  assert.equal(missing.value.enumeration.errors[0].interfaceInstanceId, null);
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
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      return { stdout: fixture.pnpQueryStdout, stderr: '' };
    },
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].parent, PARENT_ID);
  assert.equal(calls.length, 1);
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
