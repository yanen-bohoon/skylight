import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostAuditLog } from '../host/host-audit.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { createEmk850Adapter, EMK850_PROFILE, normalizePowerDevice } from '../host/power-emk850-adapter.js';
import { createPowerAnalyzerService } from '../host/power-service.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher, isUpdateBlockedAction } from '../host/actions.js';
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
  controlAuthorizer = null,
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
    controlAuthorizer,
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
  assert.equal((await service.control(PROJECT_A, { action: 'stop_output', sessionId })).ok, true);
  const events = await service.events(PROJECT_A, { sessionId, limit: 50 });
  assert.equal(events.ok, true);
  assert.ok(events.value.events.some((event) => event.type === 'control-output'));
  assert.ok(events.value.events.some((event) => event.type === 'discontinuity'));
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
    client: { kind: 'mcp', pid: 4242, name: 'opener-A' },
  });
  assert.equal(opened.ok, true);
  const sessionId = opened.value.sessionId;
  const writer = { kind: 'mcp', pid: 5555, name: 'writer-B' };
  assert.equal((await service.control(PROJECT_A, {
    action: 'start', sessionId, expectedDeviceRef: opened.value.deviceRef,
    leaseId: opened.value.leaseId, revision: 0, voltage: '9.6',
  }, { client: writer })).ok, true);
  assert.equal((await service.control(PROJECT_A, { action: 'stop_output', sessionId }, { client: writer })).ok, true);
  assert.equal((await service.sessionAction(PROJECT_A, { action: 'pause', sessionId }, { client: writer })).ok, true);

  const rows = entries;
  assert.ok(rows.length >= 4, 'handshake + start + stop + pause audited');
  for (const row of rows) {
    assert.equal(row.sessionType, 'power');
    assert.equal(row.sessionId, sessionId);
    assert.equal(row.project, 'project-a');
    assert.equal(row.actor, 'agent');
    assert.equal(row.clientKind, 'mcp');
    assert.equal(row.details.powerCommand !== undefined, true);
    assert.equal(row.details.deviceRef, opened.value.deviceRef);
    assert.equal(row.details.leaseId, opened.value.leaseId);
    assert.equal(typeof row.details.revision, 'number');
  }
  const versionRow = rows.find((row) => row.details.powerCommand === 'version');
  assert.equal(versionRow.clientPid, 4242);
  assert.equal(versionRow.clientName, 'opener-A');
  const controlRows = rows.filter((row) => row.action === 'power.control' && row.outcome === 'succeeded');
  assert.equal(controlRows.length, 2);
  const startRow = controlRows.find((row) => row.details.powerCommand === 'start');
  assert.equal(startRow.details.voltageV, 9.6);
  assert.equal(startRow.details.voltageRaw, 96);
  assert.equal(startRow.code, null);
  assert.equal(startRow.clientPid, 5555);
  assert.equal(startRow.clientName, 'writer-B');
  assert.equal(startRow.details.revision, 1);
  const stopRow = controlRows.find((row) => row.details.powerCommand === 'stop_output');
  assert.equal(stopRow.details.outcome, 'succeeded');
  assert.equal(stopRow.clientPid, 5555);
  assert.equal(stopRow.details.deviceRef, opened.value.deviceRef);
  const pauseRow = rows.find((row) => row.action === 'power.session' && row.details.powerCommand === 'pause' && row.outcome === 'succeeded');
  assert.equal(pauseRow.clientPid, 5555);
  assert.equal(pauseRow.clientName, 'writer-B');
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


test('service: cross-project event rings are isolated; unknown or foreign sessionId is structured rejected', async () => {
  const { service } = makeService();
  const openedA = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' }, {
    client: { kind: 'mcp', pid: 101, name: 'project-a-opener' },
  });
  assert.equal(openedA.ok, true);
  const sessionA = openedA.value.sessionId;
  assert.equal((await service.control(PROJECT_A, { action: 'stop_output', sessionId: sessionA })).ok, true);

  const eventsA = await service.events(PROJECT_A, {});
  assert.equal(eventsA.ok, true);
  assert.ok(eventsA.value.events.some((event) => event.type === 'session.opened' && event.data.sessionId === sessionA));
  assert.equal(eventsA.value.events.some((event) => event.data.deviceRef === openedA.value.deviceRef), true);
  assert.equal(eventsA.value.events.some((event) => event.data.leaseId === openedA.value.leaseId), true);

  const eventsB = await service.events(PROJECT_B, {});
  assert.equal(eventsB.ok, true);
  assert.deepEqual(eventsB.value.events, []);
  const serializedB = JSON.stringify(eventsB.value);
  assert.equal(serializedB.includes(sessionA), false);
  assert.equal(serializedB.includes(openedA.value.deviceRef), false);
  assert.equal(serializedB.includes(openedA.value.leaseId), false);
  assert.equal(serializedB.includes('project-a'), false);

  const foreign = await service.events(PROJECT_B, { sessionId: sessionA });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error.code, 'power/session-unknown');

  const openedB = await service.sessionAction(PROJECT_B, { action: 'open', path: 'COM_TEST_A' }, {
    client: { kind: 'mcp', pid: 202, name: 'project-b-opener' },
  });
  assert.equal(openedB.ok, false, 'same fake port remains locked by project A');
  await service.close(PROJECT_A, { sessionId: sessionA });
  const reopenedB = await service.sessionAction(PROJECT_B, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(reopenedB.ok, true);
  const eventsB2 = await service.events(PROJECT_B, {});
  assert.equal(eventsB2.ok, true);
  assert.ok(eventsB2.value.events.some((event) => event.type === 'session.opened' && event.data.sessionId === reopenedB.value.sessionId));
  assert.equal(JSON.stringify(eventsB2.value).includes(sessionA), false);
  const eventsA2 = await service.events(PROJECT_A, {});
  assert.equal(JSON.stringify(eventsA2.value).includes(reopenedB.value.sessionId), false);
});

test('service: controlAuthorizer integration enforces grants, immediate revocation and project scope', async () => {
  const rootToken = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + 7) & 0xff)).toString('base64url');
  const clients = new ClientRegistry({ rootToken });
  const granted = clients.register({ kind: 'mcp', projectKey: 'project-auth' });
  const authorizer = createControlAuthorizer();
  const { service, transports } = makeService({ controlAuthorizer: authorizer });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { power: service, controlAuthorizer: authorizer },
    controlAuthorizer: authorizer,
  });
  const call = (action, params) => dispatcher.dispatchPower({
    action,
    params: { projectKey: 'project-auth', ...params },
    client: { kind: 'mcp' },
  }, { token: granted.token });

  const opened = await call('power.session', { action: 'open', path: 'COM_TEST_A' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sessionId = opened.value.sessionId;
  const preconditions = {
    sessionId,
    expectedDeviceRef: opened.value.deviceRef,
    leaseId: opened.value.leaseId,
    revision: 0,
  };
  assert.equal(transports[0].writes.length, 1);
  const grantedStart = await call('power.control', { action: 'start', ...preconditions, voltage: '9.6' });
  assert.equal(grantedStart.ok, true, JSON.stringify(grantedStart));
  assert.equal(transports[0].writes.length, 2);

  const live = clients.authorize(granted.token, { projectKey: 'project-auth' });
  authorizer.revoke(live.scope, live.record, live.clientId);
  const revoked = await call('power.control', { action: 'start', ...preconditions, revision: 1, voltage: '5.0' });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.error.code, 'power/authorization-denied');
  assert.equal(revoked.error.details.reason, 'authorization-revoked');
  assert.equal(transports[0].writes.length, 2, 'revoked control must not write transport');

  const global = await service.control({ level: 'global' }, { action: 'stop_output', sessionId }, {
    ctx: {
      scope: { level: 'global' },
      controlAuthorizer: authorizer,
      clientRecord: live.record,
      clientId: live.clientId,
    },
  });
  assert.equal(global.ok, false);
  assert.equal(global.error.code, 'power/authorization-denied');
  assert.equal(global.error.details.reason, 'token-scope-required');
  assert.equal(transports[0].writes.length, 2);
});

test('service: UPDATE_BLOCKED_ACTIONS blocks power writes but exempts fail-safe stop_output', () => {
  assert.equal(isUpdateBlockedAction('power.session', { action: 'open' }), true);
  assert.equal(isUpdateBlockedAction('power.session', { action: 'pause' }), true);
  assert.equal(isUpdateBlockedAction('power.control', { action: 'start' }), true);
  assert.equal(isUpdateBlockedAction('power.control', { action: 'set_voltage' }), true);
  assert.equal(isUpdateBlockedAction('power.control', { action: 'stop_output' }), false);
  assert.equal(isUpdateBlockedAction('power.read', { action: 'raw' }), true);
  assert.equal(isUpdateBlockedAction('power.events', {}), true);
  assert.equal(isUpdateBlockedAction('serial.write', {}), true);
});

test('service: audit storage failure is explicit and fail-closed, never silently swallowed', async () => {
  const rows = [];
  let failRecords = false;
  const audit = {
    async ensureWritable() { return true; },
    async recordBestEffort(entry) {
      if (failRecords) return null;
      rows.push(entry);
      return entry;
    },
  };
  const { service, transports } = makeService({ audit });
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(opened.ok, true);
  const sessionId = opened.value.sessionId;
  failRecords = true;
  const stop = await service.control(PROJECT_A, { action: 'stop_output', sessionId });
  assert.equal(stop.ok, false);
  assert.equal(stop.error.code, 'power/audit-unavailable');
  assert.equal(stop.executed, true);
  assert.equal(stop.outcome, 'succeeded');
  assert.equal(transports[0].writes.length, 2, 'the explicit stop command was sent once before audit failure was surfaced');
  const pause = await service.sessionAction(PROJECT_A, { action: 'pause', sessionId });
  assert.equal(pause.ok, false);
  assert.equal(pause.error.code, 'power/audit-unavailable');
  assert.equal(transports[0].writes.length, 3);

  const throwingAudit = {
    async ensureWritable() { throw new Error('audit disk unavailable'); },
    async recordBestEffort() { return null; },
  };
  const blocked = makeService({ audit: throwingAudit });
  const blockedOpen = await blocked.service.open(PROJECT_A, { path: 'COM_TEST_A' });
  assert.equal(blockedOpen.ok, false);
  assert.equal(blockedOpen.error.code, 'power/audit-unavailable');
  assert.equal(blocked.transports.length, 0, 'audit preflight failure rejects before opening transport');
});

test('service: close honors expectedDeviceRef precondition', async () => {
  const { service } = makeService();
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(opened.ok, true);
  const wrong = await service.sessionAction(PROJECT_A, {
    action: 'close', sessionId: opened.value.sessionId, expectedDeviceRef: 'USB\VID_0483&PID_5740\OTHER',
  });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error.code, 'power/lease-conflict');
  assert.equal(wrong.error.details.reason, 'device-ref-mismatch');
  assert.equal((await service.sessionAction(PROJECT_A, { action: 'status', sessionId: opened.value.sessionId })).ok, true);
  const closed = await service.sessionAction(PROJECT_A, {
    action: 'close', sessionId: opened.value.sessionId, expectedDeviceRef: opened.value.deviceRef,
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.value.leaseReleased, true);
});

test('service: non-EMK v/i profile works end-to-end through session, service, stream and power unit', async () => {
  const fixtureDevice = fakeDevice({ path: 'COM_BENCH_1', description: 'BENCH-VI', pnpId: 'BENCH-VI-1', serialNumber: 'BENCH-1' });
  const profile = Object.freeze({
    id: 'bench-vi',
    displayName: 'Bench V/I',
    transport: Object.freeze({ dtr: true, rts: false, baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' }),
    channels: Object.freeze([
      Object.freeze({ id: 'i', role: 'primary', unit: 'A', scale: 1000, decimals: 3 }),
      Object.freeze({ id: 'v', role: 'secondary', unit: 'V', scale: 1000, decimals: 3 }),
    ]),
    power: Object.freeze({ unit: 'W', from: Object.freeze(['v', 'i']), decimals: 3 }),
    safety: Object.freeze({
      rateHz: Object.freeze({ min: 1, max: 50, default: 50 }),
      voltageSet: Object.freeze({ unit: 'V', scale: 100, precision: 2, minRaw: 0, maxRaw: 500, minV: 0, maxV: 5 }),
    }),
    limits: Object.freeze({ maxRawSamples: 64, maxEvents: 64, maxPendingFrames: 64, maxBucketWidthMs: 60000 }),
    filterReasons: Object.freeze(['bench-glitch']),
  });
  const encodeLine = (value) => Uint8Array.from(Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'));
  const adapter = {
    profile,
    normalizeDevice: normalizePowerDevice,
    matchesDevice: (device) => (device?.descriptions ?? []).includes('BENCH-VI'),
    resolveDevice: (devices, selector = {}) => {
      const normalized = devices.map(normalizePowerDevice).filter(Boolean);
      const matched = normalized.filter((device) => (device.descriptions ?? []).includes('BENCH-VI'));
      const selected = selector.path === undefined ? matched : matched.filter((device) => device.path === selector.path);
      if (selected.length === 0) return { ok: false, error: { code: 'power/device-unknown', message: 'unknown', details: { reason: 'profile-mismatch' } } };
      if (selected.length > 1) return { ok: false, error: { code: 'power/device-ambiguous', message: 'ambiguous', details: { reason: 'device-ambiguous' } } };
      return { ok: true, device: { ...selected[0], public: selected[0] } };
    },
    createDecoder: () => {
      let text = '';
      const stats = { rejects: {} };
      return {
        get stats() { return stats; },
        push(chunk) {
          text += Buffer.from(chunk).toString('utf8');
          const out = [];
          let index;
          while ((index = text.indexOf('\n')) >= 0) {
            const line = text.slice(0, index);
            text = text.slice(index + 1);
            if (line.trim() !== '') out.push(JSON.parse(line));
          }
          return out;
        },
        flush() {},
      };
    },
    parseFirmware: (version) => ({ known: version === 'BENCH-1', raw: version ?? null, malformed: version !== 'BENCH-1' }),
    capabilitiesFor: (version) => ({
      known: version === 'BENCH-1',
      minimalReadOnly: version !== 'BENCH-1',
      commands: version === 'BENCH-1'
        ? ['version', 'start', 'set_voltage', 'stop_output', 'pause', 'resume', 'set_rate', 'voltage_upload_enable', 'voltage_upload_disable']
        : ['version'],
      firmware: { raw: version ?? null },
    }),
    encodeVoltageTarget: (value) => {
      const numeric = Number(value);
      if (!Number.isFinite(numeric) || numeric < 0 || numeric > 5) {
        return { ok: false, error: { code: 'power/invalid-argument', message: 'bad voltage', details: { reason: 'voltage-out-of-range' } } };
      }
      const raw = Math.round(numeric * 100);
      if (Math.abs(raw / 100 - numeric) > 1e-9) {
        return { ok: false, error: { code: 'power/invalid-argument', message: 'unrepresentable', details: { reason: 'unrepresentable-voltage' } } };
      }
      const scale = 100;
      return { ok: true, raw, precision: 2, scale, volts: raw / scale };
    },
    buildCommand: (command, params, capabilities) => {
      if (command !== 'version' && !capabilities?.commands?.includes(command)) {
        return { ok: false, error: { code: 'power/unsupported', message: 'unsupported', details: { reason: 'capability-denied' } } };
      }
      if ((command === 'start' || command === 'set_voltage') && typeof params?.voltage !== 'undefined') {
        const encoded = adapter.encodeVoltageTarget(params.voltage);
        if (encoded.ok !== true) return encoded;
      }
      return { ok: true, bytes: encodeLine({ cmd: command, ...(params?.rateHz === undefined ? {} : { rateHz: params.rateHz }) }) };
    },
    responseIdFor: (command) => command,
    classifySample: () => null,
  };
  const transport = createFakeTransport({
    responder: (bytes) => {
      const request = JSON.parse(Buffer.from(bytes).toString('utf8').trim());
      if (request.cmd === 'version') return encodeLine({ kind: 'version', id: 'version', version: 'BENCH-1' });
      return encodeLine({ kind: 'ack', id: request.cmd, status: 0 });
    },
  });
  const service = createPowerAnalyzerService({
    adapter,
    physicalPortLock: new PhysicalPortLock(),
    enumerateDevices: async () => [fixtureDevice],
    transportFactory: async () => transport,
    commandTimeoutMs: 50,
    handshakeTimeoutMs: 50,
    now: () => 1_700_000_000_000,
  });
  try {
    const listed = await service.sessionAction(PROJECT_A, { action: 'list' });
    assert.equal(listed.ok, true);
    assert.equal(listed.value.profile.id, 'bench-vi');
    assert.equal(listed.value.devices[0].matchedProfile, true);
    const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_BENCH_1' });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const sessionId = opened.value.sessionId;
    const started = await service.control(PROJECT_A, {
      action: 'start',
      sessionId,
      expectedDeviceRef: opened.value.deviceRef,
      leaseId: opened.value.leaseId,
      revision: 0,
      voltage: '2.00',
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.value.outputState, 'on');
    const rateBad = await service.sessionAction(PROJECT_A, { action: 'set_rate', sessionId, rateHz: 51 });
    assert.equal(rateBad.ok, false);
    assert.equal(rateBad.error.code, 'power/invalid-argument');
    const rateOk = await service.sessionAction(PROJECT_A, { action: 'set_rate', sessionId, rateHz: 25 });
    assert.equal(rateOk.ok, true);

    transport.emitData(encodeLine({ kind: 'v', samples: [2000] }));
    transport.emitData(encodeLine({ kind: 'i', samples: [500] }));
    const buckets = await service.read(PROJECT_A, { action: 'buckets', sessionId, fromMs: 0, toMs: 60000, bucketMs: 60000 });
    assert.equal(buckets.ok, true, JSON.stringify(buckets));
    const bucket = buckets.value.buckets[0];
    assert.equal(buckets.value.meta.powerPair[0], 'v');
    assert.equal(buckets.value.meta.powerPair[1], 'i');
    assert.equal(buckets.value.meta.powerUnit, 'W');
    assert.equal(bucket.v.min, 2);
    assert.equal(bucket.i.min, 0.5);
    assert.equal(bucket.voltage, undefined);
    assert.equal(bucket.current, undefined);
    assert.equal(bucket.power.min, 1);
    assert.equal(bucket.power.unit, 'W');
    assert.equal(bucket.pairedCount, 1);
    assert.equal(bucket.first.vV, 2);
    assert.equal(bucket.first.iA, 0.5);
    assert.equal(bucket.first.powerUnit, 'W');
  } finally {
    await service.dispose();
  }
});


test('service: reserved profile channel id is rejected structurally before transport', async () => {
  const badProfile = {
    ...EMK850_PROFILE,
    channels: [{ ...EMK850_PROFILE.channels[0], id: 'power' }],
  };
  const adapter = createEmk850Adapter({ profile: badProfile });
  const { service, transports } = makeService({ adapter });
  const listed = await service.sessionAction(PROJECT_A, { action: 'list' });
  assert.equal(listed.ok, false);
  assert.equal(listed.error.code, 'power/unsupported');
  assert.equal(listed.error.details.reason, 'invalid-profile-channel-id');
  const opened = await service.sessionAction(PROJECT_A, { action: 'open', path: 'COM_TEST_A' });
  assert.equal(opened.ok, false);
  assert.equal(opened.error.code, 'power/unsupported');
  assert.equal(transports.length, 0);
});
