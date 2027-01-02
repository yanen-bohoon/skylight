import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostServices } from '../app/services.mjs';
import { createBenchDeviceDirectory } from '../host/bench-device-directory.js';
import { createBenchDiscovery, createBenchListService } from '../host/bench-discovery.js';

const uid = 'ABCDEF123456789012345678';
const parent = 'USB\\VID_1209&PID_0001\\' + uid;
const sky = ['00', '05'].map(mi => 'USB\\VID_1209&PID_0001&MI_' + mi + '\\7&123&0&' + mi);
const serial = { path: 'COM11', vendorId: '10C4', productId: 'EA60', serialNumber: 'Unit1',
  pnpId: 'USB\\VID_10C4&PID_EA60\\Unit1' };
const power = { path: 'COM12', vendorId: '0483', productId: '5740', serialNumber: 'EMK1',
  pnpId: 'USB\\VID_0483&PID_5740\\EMK1' };
const queryPnp = ids => ids.map(id => ({
  exists: true, instanceId: id, reportedInstanceId: id, parent, containerId: 'same',
  parentInfo: { instanceId: parent, containerId: 'same', busRelations: sky },
  busReportedDeviceDesc: 'EMKCom+',
}));
function discovery(options) {
  return createBenchDiscovery({ readDeviceDirectory: createBenchDeviceDirectory({
    platform: 'win32', listSerial: () => [], listSky: () => [], queryPnp, ...options,
  }) });
}

test('production wiring enumerates four roles without opening transports or verifying a target', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bench-directory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const forbidden = () => assert.fail('active device access');
  let scans = 0;
  const host = createHostServices({
    dataDir: join(root, 'data'), logsDir: join(root, 'logs'), platform: 'win32',
    env: { SKYLIGHT_BENCH_LIST: '1' }, benchListSkyInterfaces: () => sky,
    powerEnumerateDevices: () => { scans++; return [power, serial]; }, debugPnpQuery: queryPnp,
    logicEnumerateDevices: forbidden, debugEnumerateProbes: forbidden,
    powerTransportFactory: forbidden, logicTransportFactory: forbidden, debugAdapterFactory: forbidden,
  });
  t.after(() => host.dispose());
  assert.equal(scans, 0);
  const result = await host.bench.list({ projectKey: 'project-alpha' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(scans, 1);
  assert.equal(result.value.counts.availableCandidates, 4);
  assert.doesNotMatch(JSON.stringify(result.value), /COM11|COM12|VID_1209|7&123/);
  const records = host.bench.snapshot().records;
  assert.deepEqual(records.map(r => r.stableDeviceId).sort(), [
    'bench-v1:logic:pnp-serial:' + uid, 'bench-v1:power:pnp-serial:EMK1',
    'bench-v1:probe:pnp-serial:' + uid, 'bench-v1:serial:pnp-serial:UNIT1',
  ]);
  assert.ok(records.every(r => !r.debug.targetVerified && !r.debug.active));
  assert.equal(host.bench.write, undefined);
});

test('hotplug keeps identity across COM moves, rejects clones and invalidates failures', async () => {
  let ports = [serial];
  const d = discovery({ listSerial: () => ports });
  const service = createBenchListService({ discovery: d, registry: { list: () => ({ ok: true, benches: [] }) } });
  const scan = async () => (await d.refresh()).snapshot.records;
  const [original] = await scan();
  ports = [{ ...serial, path: 'COM44' }];
  assert.equal((await scan())[0].stableDeviceId, original.stableDeviceId);
  ports.push(serial);
  await scan();
  const result = await service.list({ projectKey: 'project-alpha' });
  assert.equal(result.value.candidates[0].ambiguous, true);
  assert.equal(result.value.counts.availableCandidates, 0);
  ports = [];
  assert.deepEqual(await scan(), []);
  ports = [serial];
  await scan();
  ports = [serial, { ...serial, path: 'com11', serialNumber: 'Other' }];
  assert.equal((await d.refresh()).ok, false);
  assert.equal(d.snapshot(), null);
});

test('rejects conflicting parent evidence, partial PnP results and cancelled reads', async () => {
  let rows = queryPnp(sky);
  const d = discovery({ listSky: () => sky, queryPnp: () => rows });
  assert.equal((await d.refresh()).ok, true);
  rows[0].parentInfo.containerId = 'different';
  assert.equal((await d.refresh()).ok, false);
  assert.equal(d.snapshot(), null);
  rows = [];
  assert.equal((await d.refresh()).ok, false);
  const read = createBenchDeviceDirectory({ listSerial: () => assert.fail(), listSky: () => assert.fail() });
  await assert.rejects(read({ signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('locators and contradictory serial fields stay unverified, generic VCP is not power', async () => {
  const d = discovery({
    listSerial: () => [{ path: 'COM1', stableId: 'invented' }, { ...serial, serialNumber: 'other' },
      { ...power, serialNumber: '5&1&0&2', pnpId: 'USB\\VID_0483&PID_5740\\5&1&0&2' }],
    queryPnp: ids => queryPnp(ids).map(row => ({ ...row, busReportedDeviceDesc: 'Generic' })),
  });
  const { records } = (await d.refresh()).snapshot;
  assert.equal(records.length, 3);
  assert.ok(records.every(r => !r.identityVerified && r.channel === 'serial'));
});

test('ESP serial and JTAG require a shared PnP parent, never a COM-derived identity', async () => {
  const mac = 'AA:BB:CC:DD:EE:01';
  const usb = 'USB\\VID_303A&PID_1001';
  const id = usb + '&MI_00\\7&12&0&00';
  const port = { path: 'COM3', vendorId: '303A', productId: '1001', pnpId: id };
  const row = {
    exists: true, instanceId: id, reportedInstanceId: id, parent: usb + '\\' + mac,
    parentInfo: { instanceId: usb + '\\' + mac, busRelations: [id, usb + '&MI_02\\7&12&0&02'] },
  };
  const d = discovery({ listSerial: () => [port], queryPnp: () => [row] });
  assert.deepEqual((await d.refresh()).snapshot.records.map(r => r.stableDeviceId),
    ['bench-v1:probe:usb-mac:' + mac, 'bench-v1:serial:usb-mac:' + mac]);
  row.parentInfo.busRelations.pop();
  assert.deepEqual((await d.refresh()).snapshot.records.map(r => r.stableDeviceId), [null]);
});

test('Windows COM catalog only: Linux and macOS skip serial and PnP enumeration', async () => {
  for (const platform of ['linux', 'darwin']) {
    const forbidden = () => assert.fail('unsupported platform enumeration');
    const read = createBenchDeviceDirectory({ platform, listSerial: forbidden, listSky: forbidden, queryPnp: forbidden });
    assert.deepEqual(await read(), { interfaces: [] });
  }
  const read = createBenchDeviceDirectory({ platform: 'win32', listSky: () => [], queryPnp,
    listSerial: () => [serial, { path: '/dev/ttyUSB0', serialNumber: 'Unit2' }] });
  assert.deepEqual((await read()).interfaces.map(row => row.clues.comPort), ['COM11']);
});

test('Host directory identify requires a trusted backend and feeds only matching fresh bind scans', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bench-identify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectKey = 'project-alpha';
  const scope = { level: 'project', projectKey };
  const context = { projectKey, scope, liveAuthorize: () => ({ scope }), client: { kind: 'mcp', pid: 77 } };
  let starts = 0;
  const backend = {
    version: 'v0.12.0', zeroSideEffectVerified: true, profileRef: 'stm32u5a5',
    start() {
      starts++;
      return { version: this.version, exited: Promise.resolve(true), killTree() {},
        read: cmd => cmd.endsWith(' 1') ? '0x481' : '0x12345678 0x12345678 0x12345678' };
    },
  };
  for (const mode of ['missing', 'revoked', 'changed', 'success']) {
    const env = { SKYLIGHT_BENCH_RESOLVE: '1', SKYLIGHT_BENCH_BIND: '1', SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: root, SKYLIGHT_OPENOCD_PATH: join(root, 'unused.exe') };
    let container = 'initial';
    const host = createHostServices({
      dataDir: join(root, mode), logsDir: join(root, mode, 'logs'), platform: 'win32', env,
      benchListSkyInterfaces: () => sky, powerEnumerateDevices: () => [],
      debugPnpQuery: ids => queryPnp(ids).map(r => ({ ...r, containerId: container,
        parentInfo: { ...r.parentInfo, containerId: container } })),
      benchIdentifyBackend: mode === 'missing' ? null : backend,
    });
    t.after(() => host.dispose());
    const { bench } = host;
    const candidate = (await bench.list(context)).value.candidates.find(c => c.role === 'probe');
    if (mode === 'revoked') host.controlAuthorizer.revoke(scope);
    const result = await bench.identify({ ...context, args: { project: projectKey, candidateId: candidate.candidateId } });
    if (mode === 'missing' || mode === 'revoked') {
      assert.equal(result.error.details.reason, mode === 'missing' ? 'backend-unverified' : 'probe-read-denied');
      assert.equal(starts, 0);
      continue;
    }
    assert.ok(result.ok, JSON.stringify(result));
    if (mode === 'changed') container = 'replacement';
    const binding = { role: 'probe', stableDeviceId: candidate.stableDeviceId, identitySource: candidate.identitySource };
    const bound = await bench.write({ ...context, tool: 'bench_bind', args: { project: projectKey,
      targetId: result.value.targetId, profileRef: result.value.profileRef, bindings: [binding],
      alias: 'test-bench', expectedRevision: 0 } });
    assert.equal(bound.ok, mode === 'success', JSON.stringify(bound));
  }
});

test('two ESP MI_00 requests require a complete one-to-one reply before publishing any role', async () => {
  const usb = 'USB\\VID_303A&PID_1001';
  const ports = [1, 2].map(n => ({ path: 'COM' + n, vendorId: '303A', productId: '1001',
    pnpId: usb + '&MI_00\\7&1' + n + '&0&00' }));
  const rows = ports.map(({ pnpId }, i) => {
    const parent = usb + '\\AA:BB:CC:DD:EE:0' + (i + 1);
    return { instanceId: pnpId, reportedInstanceId: pnpId, exists: true, parent,
      parentInfo: { instanceId: parent, busRelations: [pnpId, pnpId.replace('MI_00', 'MI_02').replace(/00$/, '02')] } };
  });
  let reply = rows.toReversed();
  const d = discovery({ listSerial: () => [...ports, serial], queryPnp: () => reply });
  assert.equal((await d.refresh()).snapshot.records.length, 5);
  const [a, b] = rows;
  for (reply of [[a], [a, a], [a, b, b], [a, { ...b, exists: false }],
    [a, { ...b, instanceId: 'other', reportedInstanceId: 'other' }], [a, { ...b, reportedInstanceId: a.instanceId }]]) {
    assert.equal((await d.refresh()).ok, false);
    assert.equal(d.snapshot(), null);
  }
});
