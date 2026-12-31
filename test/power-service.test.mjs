import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostAuditLog } from '../host/host-audit.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { createEmk850Adapter } from '../host/power-emk850-adapter.js';
import { createPowerAnalyzerService } from '../host/power-service.js';
import {
  createFakeTransport,
  currentFrame,
  emkResponder,
  fakeDevice,
  voltageFrame,
} from './power-test-helpers.mjs';

const PROJECT_A = { level: 'project', projectKey: 'project-a' };
const PROJECT_B = { level: 'project', projectKey: 'project-b' };

function makeService({
  devices = [fakeDevice()],
  responder = emkResponder(),
  lock = new PhysicalPortLock(),
  audit = null,
  adapter = createEmk850Adapter(),
  eventsCapacity = 32,
} = {}) {
  const transports = [];
  const service = createPowerAnalyzerService({
    adapter,
    physicalPortLock: lock,
    enumerateDevices: async () => devices,
    transportFactory: async ({ device, profile, options }) => {
      assert.equal(profile.transport.dtr, true);
      assert.equal(options.dtr, true);
      const transport = createFakeTransport({ responder });
      transport.devicePath = device.path;
      transports.push(transport);
      return transport;
    },
    audit,
    commandTimeoutMs: 30,
    handshakeTimeoutMs: 30,
    eventsCapacity,
    now: () => 1_700_000_000_000,
  });
  return { service, transports, lock };
}

test('service: open resolves unique profile match, returns lease/revision and lists project-scoped sessions', async () => {
  const { service, transports } = makeService();
  const listed = await service.sessionAction(PROJECT_A, { action: 'list' });
  assert.equal(listed.ok, true);
  assert.equal(listed.value.devices.length, 1);
  assert.equal(listed.value.devices[0].matchedProfile, true);
  assert.equal(listed.value.sessions.length, 0);

  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' }, {
    client: { kind: 'mcp', pid: process.pid, name: 'test' },
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.value.sessionId.startsWith('power-'), true);
  assert.equal(typeof opened.value.leaseId, 'string');
  assert.equal(opened.value.revision, 0);
  assert.equal(opened.value.deviceRef, 'USB\\VID_0483&PID_5740\\TESTA');
  assert.equal(opened.value.transport.dtr, true);
  assert.equal(opened.value.capabilities.minimalReadOnly, false);
  assert.equal(transports[0].writes.length, 1);
  assert.equal(transports[0].writes[0].join(','), '237,253,2,16,0', 'open is read-only handshake only');

  const listA = await service.sessionAction(PROJECT_A, { action: 'list' });
  assert.equal(listA.value.sessions.length, 1);
  const listB = await service.sessionAction(PROJECT_B, { action: 'list' });
  assert.equal(listB.value.sessions.length, 0, 'sessions are project-scoped');

  const hidden = await service.sessionAction(PROJECT_B, { action: 'status', sessionId: opened.value.sessionId });
  assert.equal(hidden.ok, false);
  assert.equal(hidden.error.code, 'power/session-unknown');

  const status = await service.sessionAction(PROJECT_A, { action: 'status', sessionId: opened.value.sessionId });
  assert.equal(status.ok, true);
  assert.equal(status.value.state, 'open');

  const closed = await service.sessionAction(PROJECT_A, { action: 'close', sessionId: opened.value.sessionId });
  assert.equal(closed.ok, true);
  assert.equal(closed.value.leaseReleased, true);
  const afterClose = await service.sessionAction(PROJECT_A, { action: 'status', sessionId: opened.value.sessionId });
  assert.equal(afterClose.error.code, 'power/session-unknown');
});

test('service: generic VID/PID multi-device ambiguity rejected; exact selector resolves; generic profile mismatch unknown', async () => {
  const devices = [
    fakeDevice({ path: 'COM_TEST_A', pnpId: 'USB\\VID_0483&PID_5740\\A', description: 'EMKCom+' }),
    fakeDevice({ path: 'COM_TEST_B', pnpId: 'USB\\VID_0483&PID_5740\\B', description: 'EMKCom+' }),
  ];
  const { service } = makeService({ devices });
  const ambiguous = await service.sessionAction(PROJECT_A, { action: 'open' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'power/device-ambiguous');
  assert.equal(ambiguous.error.details.reason, 'device-ambiguous');
  assert.equal(ambiguous.error.details.candidateCount, 2);

  const selected = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_B' });
  assert.equal(selected.ok, true);
  assert.equal(selected.value.deviceRef, 'USB\\VID_0483&PID_5740\\B');

  const genericService = makeService({ devices: [fakeDevice({ description: 'Generic USB Serial' })] }).service;
  const generic = await genericService.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(generic.ok, false);
  assert.equal(generic.error.code, 'power/device-unknown');
  assert.equal(generic.error.details.reason, 'profile-mismatch');
});

test('service: shared physical port lock rejects concurrent open as lease conflict across projects, releases on close', async () => {
  const lock = new PhysicalPortLock();
  const responder = emkResponder();
  const first = makeService({ lock, responder });
  const second = makeService({ lock, responder });
  const opened = await first.service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(opened.ok, true);

  const conflict = await second.service.sessionAction(PROJECT_B, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'power/lease-conflict');
  assert.equal(conflict.error.details.reason, 'port-busy');
  assert.equal(second.transports.length, 0, 'conflicting open must not construct/open a transport');

  await first.service.sessionAction(PROJECT_A, { action: 'close', sessionId: opened.value.sessionId });
  const reopened = await second.service.sessionAction(PROJECT_B, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(reopened.ok, true);
});

test('service: start/set_voltage require expectedDeviceRef plus lease/revision preconditions and reject stale values', async () => {
  const { service, transports } = makeService();
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  const sessionId = opened.value.sessionId;
  const expectedDeviceRef = opened.value.deviceRef;
  const leaseId = opened.value.leaseId;

  const missingTarget = await service.control(PROJECT_A, {
    action: 'start', sessionId, voltage: '9.6', leaseId, revision: 0,
  });
  assert.equal(missingTarget.ok, false);
  assert.equal(missingTarget.error.code, 'power/invalid-argument');
  assert.equal(missingTarget.error.details.reason, 'missing-expected-device-ref');

  const missingPre = await service.control(PROJECT_A, {
    action: 'start', sessionId, expectedDeviceRef, voltage: '9.6',
  });
  assert.equal(missingPre.ok, false);
  assert.equal(missingPre.error.code, 'power/invalid-argument');
  assert.equal(missingPre.error.details.reason, 'missing-precondition');

  const wrongLease = await service.control(PROJECT_A, {
    action: 'start', sessionId, expectedDeviceRef, leaseId: 'wrong-lease', revision: 0, voltage: '9.6',
  });
  assert.equal(wrongLease.ok, false);
  assert.equal(wrongLease.error.code, 'power/lease-conflict');
  assert.equal(wrongLease.error.details.reason, 'lease-mismatch');

  const wrongRevision = await service.control(PROJECT_A, {
    action: 'start', sessionId, expectedDeviceRef, leaseId, revision: 5, voltage: '9.6',
  });
  assert.equal(wrongRevision.ok, false);
  assert.equal(wrongRevision.error.code, 'power/lease-conflict');
  assert.equal(wrongRevision.error.details.reason, 'revision-mismatch');

  const wrongRef = await service.control(PROJECT_A, {
    action: 'start', sessionId, expectedDeviceRef: 'OTHER', leaseId, revision: 0, voltage: '9.6',
  });
  assert.equal(wrongRef.ok, false);
  assert.equal(wrongRef.error.code, 'power/lease-conflict');
  assert.equal(wrongRef.error.details.reason, 'device-ref-mismatch');
  assert.equal(transports[0].writes.length, 1, 'rejected preconditions must not write');

  const started = await service.control(PROJECT_A, {
    action: 'start', sessionId, expectedDeviceRef, leaseId, revision: 0, voltage: '9.6',
  });
  assert.equal(started.ok, true);
  assert.equal(started.value.outputState, 'on');
  assert.equal(started.value.revision, 1);
  assert.equal(transports[0].writes[1].join(','), '237,253,4,115,96,0,0');

  const stale = await service.control(PROJECT_A, {
    action: 'set_voltage', sessionId, expectedDeviceRef, leaseId, revision: 0, voltage: '5.0',
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.details.reason, 'revision-mismatch');

  const changed = await service.control(PROJECT_A, {
    action: 'set_voltage', sessionId, expectedDeviceRef, leaseId, revision: 1, voltage: '5.0',
  });
  assert.equal(changed.ok, true);
  assert.equal(changed.value.revision, 2);
  assert.equal(transports[0].writes[2].join(','), '237,253,4,115,50,0,0');
});

test('service: voltage setpoint rejects out-of-range and unrepresentable values without writing', async () => {
  const { service, transports } = makeService();
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  const sessionId = opened.value.sessionId;
  const base = {
    action: 'start', sessionId, expectedDeviceRef: opened.value.deviceRef, leaseId: opened.value.leaseId, revision: 0,
  };
  for (const [voltage, reason] of [
    ['9.65', 'unrepresentable-voltage'],
    [9.65, 'unrepresentable-voltage'],
    ['20.1', 'voltage-out-of-range'],
    ['-0.1', 'voltage-out-of-range'],
    ['abc', 'malformed-voltage'],
  ]) {
    const result = await service.control(PROJECT_A, { ...base, voltage });
    assert.equal(result.ok, false, `voltage ${String(voltage)} must reject`);
    assert.equal(result.error.code, 'power/invalid-argument');
    assert.equal(result.error.details.reason, reason);
  }
  assert.equal(transports[0].writes.length, 1, 'rejected setpoints never reach the wire');
  const max = await service.control(PROJECT_A, { ...base, voltage: '20' });
  assert.equal(max.ok, true);
  assert.equal(transports[0].writes[1].join(','), '237,253,4,115,200,0,0');
});

test('service: stop_output one explicit call sends 0x5F and has no second confirmation; wrong target rejected', async () => {
  const { service, transports } = makeService();
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  const sessionId = opened.value.sessionId;
  const wrong = await service.control(PROJECT_A, {
    action: 'stop_output', sessionId, expectedDeviceRef: 'OTHER', leaseId: opened.value.leaseId, revision: 0,
  });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error.code, 'power/lease-conflict');
  assert.equal(transports[0].writes.length, 1);
  const stopped = await service.control(PROJECT_A, { action: 'stop_output', sessionId });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.outputState, 'off');
  assert.equal(transports[0].writes[1].join(','), '237,253,2,95,0');
  assert.equal(transports[0].writes.length, 2);
});

test('service: unknown firmware downgrades to minimal read-only; control and telemetry writes are rejected', async () => {
  const { service, transports } = makeService({ responder: emkResponder({ version: 'UNKNOWN-FW' }) });
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(opened.ok, true);
  assert.equal(opened.value.capabilities.minimalReadOnly, true);
  const sessionId = opened.value.sessionId;
  const start = await service.control(PROJECT_A, {
    action: 'start', sessionId, expectedDeviceRef: opened.value.deviceRef,
    leaseId: opened.value.leaseId, revision: 0, voltage: '9.6',
  });
  assert.equal(start.ok, false);
  assert.equal(start.error.code, 'power/unsupported');
  const pause = await service.sessionAction(PROJECT_A, { action: 'pause', sessionId });
  assert.equal(pause.ok, false);
  assert.equal(pause.error.code, 'power/unsupported');
  assert.equal(transports[0].writes.length, 1);
  assert.equal((await service.read(PROJECT_A, { action: 'raw', sessionId })).ok, true);
  assert.equal((await service.read(PROJECT_A, { action: 'buckets', sessionId })).ok, true);
  assert.equal((await service.events(PROJECT_A, { sessionId })).ok, true);
});

test('service: session telemetry controls, read raw/buckets, events and structured unknown-action rejection', async () => {
  const { service, transports } = makeService();
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  const sessionId = opened.value.sessionId;
  assert.equal((await service.sessionAction(PROJECT_A, { action: 'pause', sessionId })).ok, true);
  assert.equal((await service.sessionAction(PROJECT_A, { action: 'resume', sessionId })).ok, true);
  assert.equal((await service.sessionAction(PROJECT_A, { action: 'set_rate', sessionId, rateHz: 200 })).ok, true);
  assert.equal((await service.sessionAction(PROJECT_A, { action: 'voltage_upload', sessionId, enabled: true })).ok, true);
  assert.equal((await service.sessionAction(PROJECT_A, { action: 'voltage_upload', sessionId, mode: 'disable' })).ok, true);
  transports[0].emitData(currentFrame([100000]));
  transports[0].emitData(voltageFrame([960]));
  const raw = await service.read(PROJECT_A, { action: 'raw', sessionId, limit: 10 });
  assert.equal(raw.ok, true);
  assert.equal(raw.value.samples.length, 2);
  const buckets = await service.read(PROJECT_A, { action: 'buckets', sessionId, bucketMs: 1000 });
  assert.equal(buckets.ok, true);
  assert.equal(buckets.value.buckets.length >= 1, true);
  const events = await service.events(PROJECT_A, { sessionId, limit: 50 });
  assert.equal(events.ok, true);
  assert.ok(events.value.events.some((event) => event.type === 'control.output' || event.type === 'discontinuity'));
  const serviceEvents = await service.events(PROJECT_A, {});
  assert.equal(serviceEvents.ok, true);
  assert.ok(serviceEvents.value.events.some((event) => event.type === 'session.opened'));

  const badSessionAction = await service.sessionAction(PROJECT_A, { action: 'flash_firmware', sessionId });
  assert.equal(badSessionAction.ok, false);
  assert.equal(badSessionAction.error.code, 'power/invalid-argument');
  const badControl = await service.control(PROJECT_A, { action: 'raw_write', sessionId });
  assert.equal(badControl.ok, false);
  assert.equal(badControl.error.code, 'power/invalid-argument');
  const badRead = await service.read(PROJECT_A, { action: 'memory', sessionId });
  assert.equal(badRead.ok, false);
  assert.equal(badRead.error.code, 'power/invalid-argument');
});

test('service: every actual write enters host persistent audit with action, session type and scalar details', async () => {
  const entries = [];
  const documentStore = {
    async read() { return { version: 1, entries: [...entries] }; },
    async write(document) {
      entries.length = 0;
      entries.push(...document.entries);
    },
  };
  const audit = new HostAuditLog({ documentStore, now: () => 1_700_000_000_000 });
  const { service } = makeService({ audit });
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' }, {
    client: { kind: 'mcp', pid: 4242, name: 'agent-test' },
  });
  assert.equal(opened.ok, true);
  const sessionId = opened.value.sessionId;
  assert.equal((await service.control(PROJECT_A, {
    action: 'start', sessionId, expectedDeviceRef: opened.value.deviceRef,
    leaseId: opened.value.leaseId, revision: 0, voltage: '9.6',
  })).ok, true);
  assert.equal((await service.control(PROJECT_A, { action: 'stop_output', sessionId })).ok, true);
  assert.equal((await service.sessionAction(PROJECT_A, { action: 'pause', sessionId })).ok, true);

  const rows = entries;
  assert.ok(rows.length >= 4, 'handshake + start + stop + pause audited');
  for (const row of rows) {
    assert.equal(row.sessionType, 'power');
    assert.equal(row.sessionId, sessionId);
    assert.equal(row.project, 'project-a');
    assert.equal(row.actor, 'agent');
    assert.equal(row.clientKind, 'mcp');
    assert.equal(row.details.powerCommand !== undefined, true);
  }
  const controlRows = rows.filter((row) => row.action === 'power.control' && row.outcome === 'succeeded');
  assert.equal(controlRows.length, 2);
  const startRow = controlRows.find((row) => row.details.powerCommand === 'start');
  assert.equal(startRow.details.voltageV, 9.6);
  assert.equal(startRow.details.voltageRaw, 96);
  assert.equal(startRow.code, null);
  const stopRow = controlRows.find((row) => row.details.powerCommand === 'stop_output');
  assert.equal(stopRow.details.outcome, 'succeeded');
  assert.ok(rows.some((row) => row.action === 'power.session' && row.details.powerCommand === 'pause' && row.outcome === 'succeeded'));
  assert.ok(rows.some((row) => row.action === 'power.session' && row.details.powerCommand === 'version' && row.outcome === 'succeeded'));
});

test('service: blocked capability write is audited as blocked and transport errors return structured codes', async () => {
  const rows = [];
  const audit = { async recordBestEffort(entry) { rows.push(entry); } };
  const { service } = makeService({ responder: emkResponder({ version: 'UNKNOWN-FW' }), audit });
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  const denied = await service.control(PROJECT_A, {
    action: 'start', sessionId: opened.value.sessionId, expectedDeviceRef: opened.value.deviceRef,
    leaseId: opened.value.leaseId, revision: 0, voltage: '9.6',
  });
  assert.equal(denied.error.code, 'power/unsupported');
  assert.ok(rows.some((row) => row.action === 'power.control' && row.outcome === 'blocked'));

  const missingLock = createPowerAnalyzerService({
    enumerateDevices: async () => [fakeDevice()],
    transportFactory: async () => createFakeTransport(),
  });
  const noLock = await missingLock.open(PROJECT_A, { path: 'COM_TEST_A' });
  assert.equal(noLock.ok, false);
  assert.equal(noLock.error.code, 'power/unsupported');
  await missingLock.dispose();
  await service.dispose();
});
