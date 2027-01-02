import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LogicAnalyzerService,
} from '../host/logic-service.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { HostAuditLog, HOST_AUDIT_DETAIL_KEYS, INTERNAL_AUDIT_ACTIONS } from '../host/host-audit.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { ACTION_IMPACTS } from '../host/host-policy.js';
import { isUpdateBlockedAction } from '../host/actions.js';
import {
  LA_STATE,
  LA_STAT_FLAGS,
  LOGIC_ACTION_LIST,
  LOGIC_AUDIT_DETAIL_KEYS,
  LOGIC_ERROR_CODES,
  LOGIC_TOOL_ACTIONS,
  SKY_STATUS,
} from '../host/logic-contract.js';
import {
  createFakeProbeTransport,
  fixtureBytes,
  sampleDevice,
  sampleDeviceB,
  SERIAL_A,
  SERIAL_B,
} from './logic-test-helpers.mjs';

const PROJECT = 'demo';
const SCOPE = { level: 'project', projectKey: PROJECT };
const DEVICE_REF = `skylight-probe:${SERIAL_A}`;
const CONFIG = { width: 8, clkSrc: 1, sampleCount: 64 };

function createAudit() {
  const records = [];
  let failPreflight = false;
  let failRecord = () => false;
  return {
    records,
    setFailPreflight(value) { failPreflight = value; },
    setFailRecord(fn) { failRecord = fn; },
    async ensureWritable() {
      if (failPreflight) throw new Error('audit store unavailable');
      return true;
    },
    async record(entry) {
      if (failRecord(entry)) throw new Error('audit write failed');
      records.push(entry);
      return entry;
    },
  };
}

function createHarness({
  devices = [sampleDevice()],
  existingSessions,
  audit = createAudit(),
  fakeOptions = {},
  sessionOptions = {},
  maxSessions,
  authorizer = createControlAuthorizer(),
} = {}) {
  const fake = createFakeProbeTransport(fakeOptions);
  const records = [];
  const lock = new PhysicalPortLock();
  let enumerateCalls = 0;
  let transportCalls = 0;
  let sessionList = existingSessions ?? [];
  let failEnumerate = false;
  const service = new LogicAnalyzerService({
    enumerateDevices: async () => {
      enumerateCalls += 1;
      if (failEnumerate) throw new Error('enumeration broke');
      return typeof devices === 'function' ? devices() : devices;
    },
    transportFactory: async () => {
      transportCalls += 1;
      return fake.transport;
    },
    physicalPortLock: lock,
    sessions: { listSessions: () => (typeof sessionList === 'function' ? sessionList() : sessionList) },
    audit,
    controlAuthorizer: authorizer,
    ...(Number.isInteger(maxSessions) ? { maxSessions } : {}),
    sessionOptions: { readPollMs: 2, ...sessionOptions },
  });
  const record = Object.freeze({ kind: 'mcp', agent: 'agent-1', projectKey: PROJECT, pid: 4242, createdAt: 1 });
  let live = { scope: SCOPE, record, clientId: 7 };
  const ctx = {
    scope: SCOPE,
    controlAuthorizer: authorizer,
    clientRecord: record,
    clientId: 7,
    liveAuthorize: () => live,
  };
  const client = { kind: 'mcp', pid: 4242, name: 'logic-test' };
  const run = (action, params, overrides = {}) => service.command({
    ctx: overrides.ctx ?? ctx,
    action,
    params,
    client: overrides.client ?? client,
  });
  const sessionAction = (verb, extra = {}, overrides = {}) => run(LOGIC_TOOL_ACTIONS.logic_session, {
    projectKey: PROJECT, action: verb, ...extra,
  }, overrides);
  const captureAction = (verb, sessionId, extra = {}, overrides = {}) => run(LOGIC_TOOL_ACTIONS.logic_capture, {
    projectKey: PROJECT, action: verb, sessionId, ...extra,
  }, overrides);
  const open = async (extra = {}, overrides = {}) => {
    const opened = await sessionAction('open', { deviceRef: DEVICE_REF, ...extra }, overrides);
    return opened;
  };
  return {
    service, fake, audit, authorizer, lock, ctx, record, client, run, sessionAction, captureAction, open,
    setLive(value) { live = value; },
    setExistingSessions(value) { sessionList = value; },
    setFailEnumerate(value) { failEnumerate = value; },
    get enumerateCalls() { return enumerateCalls; },
    get transportCalls() { return transportCalls; },
    lockOwnerCount() {
      // PhysicalPortLock has no public owner listing; acquire a probe key to test occupancy.
      const probe = lock.acquire(['path:PROBE-OCCUPANCY-CHECK'], { ownerId: 'probe-check' });
      if (probe === null) return -1;
      lock.release('probe-check', probe);
      return 0;
    },
  };
}

test('end-to-end service lifecycle: list/open/burst/read/edges/measure/stream/stop/close with audit', async () => {
  const h = createHarness();
  try {
    assert.equal(ACTION_IMPACTS.logic.includes('read'), true);
    assert.equal(ACTION_IMPACTS.logic.includes('control'), true);
    for (const action of LOGIC_ACTION_LIST) {
      assert.ok(INTERNAL_AUDIT_ACTIONS.includes(action), `${action} is audited`);
    }
    const listed = await h.sessionAction('list');
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.equal(listed.value.devices.length, 1);
    assert.equal(listed.value.devices[0].deviceRef, DEVICE_REF);
    assert.equal(listed.value.devices[0].endpoints.length, 2);

    const opened = await h.open();
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const sessionId = opened.value.sessionId;
    assert.equal(opened.value.projectKey, PROJECT);
    assert.equal(opened.value.revision, 0);
    assert.equal(opened.value.generation, 0);
    assert.equal(opened.value.captureState, 'idle');
    assert.equal(typeof opened.value.leaseId, 'string');
    assert.equal(opened.value.sideEffects, undefined);
    assert.equal(h.lockOwnerCount(), 0);

    const configured = await h.captureAction('config', sessionId, { config: CONFIG });
    assert.equal(configured.ok, true, JSON.stringify(configured));
    assert.equal(configured.value.revision, 1);
    assert.equal(configured.value.config.sampleCount, 64);
    assert.equal(configured.value.sideEffects.targetReset, false);

    const burst = await h.captureAction('start_burst', sessionId, { config: { width: 16, clkSrc: 1, sampleCount: 32 } });
    assert.equal(burst.ok, true, JSON.stringify(burst));
    assert.equal(burst.value.complete, true);
    assert.equal(burst.value.integrity.ok, true);
    assert.equal(burst.value.sideEffects.targetReset, true);
    assert.equal(burst.value.sideEffects.com23Disabled, true);
    assert.equal(burst.value.width, 16);

    const samples = await h.run(LOGIC_TOOL_ACTIONS.logic_read, {
      projectKey: PROJECT, action: 'samples', sessionId, limit: 16,
    });
    assert.equal(samples.ok, true, JSON.stringify(samples));
    assert.equal(samples.value.sampleCount, 8);
    assert.equal(samples.value.byteLength, 16);
    assert.equal(samples.value.width, 16);
    const events = await h.run(LOGIC_TOOL_ACTIONS.logic_read, {
      projectKey: PROJECT, action: 'events', sessionId, afterCursor: 0, limit: 20,
    });
    assert.equal(events.ok, true, JSON.stringify(events));
    assert.ok(events.value.events.some((event) => event.type === 'capture_complete'));
    const edges = await h.run(LOGIC_TOOL_ACTIONS.logic_edges, {
      projectKey: PROJECT, action: 'edges', sessionId, channels: [0], edge: 'both', limit: 8,
    });
    assert.equal(edges.ok, true, JSON.stringify(edges));
    const measure = await h.run(LOGIC_TOOL_ACTIONS.logic_edges, {
      projectKey: PROJECT, action: 'measure', sessionId, channels: [0],
    });
    assert.equal(measure.ok, true, JSON.stringify(measure));
    assert.equal(measure.value.rate.source, 'tim4');

    const stream = await h.captureAction('start_stream', sessionId, { config: CONFIG });
    assert.equal(stream.ok, true, JSON.stringify(stream));
    h.fake.emitStream(fixtureBytes(40));
    await new Promise((resolve) => setTimeout(resolve, 15));
    const stopped = await h.captureAction('stop', sessionId, { projectKey: opened.value.projectKey });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.captureState, 'stream_stopped');
    assert.equal(stopped.value.complete, true);
    const stoppedSamples = await h.run(LOGIC_TOOL_ACTIONS.logic_read, {
      projectKey: PROJECT, action: 'samples', sessionId, limit: 100,
    });
    assert.equal(stoppedSamples.ok, true);
    assert.equal(stoppedSamples.value.sampleCount, 40);

    const closed = await h.sessionAction('close', { sessionId });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.value.closed, true);
    assert.equal(closed.value.leaseReleased, true);
    assert.equal(h.service.sessions().length, 0);

    // Audit entries carry deviceRef/revision/leaseId/outcome + per-request client,
    // never interface paths, tokens or sample contents.
    assert.ok(h.audit.records.length >= 10);
    const serialized = JSON.stringify(h.audit.records);
    assert.equal(serialized.includes('\\\\?\\'), false, 'no WinUSB path in audit');
    assert.equal(serialized.includes('usb#vid'), false);
    assert.equal(serialized.includes('dataBase64'), false);
    const words = serialized.includes('token') ? serialized : '';
    assert.equal(/password|authorization:|bearer/i.test(words), false);
    const openAudit = h.audit.records.find((entry) => entry.action === LOGIC_TOOL_ACTIONS.logic_session && entry.details.logicCommand === 'open');
    assert.equal(openAudit.sessionType, 'logic');
    assert.equal(openAudit.project, PROJECT);
    assert.equal(openAudit.outcome, 'succeeded');
    assert.equal(openAudit.client.kind, 'mcp');
    assert.equal(openAudit.client.pid, 4242);
    assert.equal(openAudit.client.name, 'logic-test');
    assert.equal(openAudit.details.deviceRef, DEVICE_REF);
    assert.equal(openAudit.details.revision, 0);
    assert.equal(typeof openAudit.details.leaseId, 'string');
    const burstAudit = h.audit.records.find((entry) => entry.action === LOGIC_TOOL_ACTIONS.logic_capture && entry.details.logicCommand === 'start_burst');
    assert.equal(burstAudit.details.width, 16);
    assert.equal(burstAudit.details.targetReset, true);
    assert.equal(burstAudit.details.com23Disabled, true);
    assert.equal(burstAudit.details.integrityOk, true);
    assert.equal(burstAudit.details.complete, true);
    assert.equal(burstAudit.details.samples_captured, 32);
    const stopAudit = h.audit.records.find((entry) => entry.action === LOGIC_TOOL_ACTIONS.logic_capture && entry.details.logicCommand === 'stop');
    assert.equal(stopAudit.details.captureState, 'stream_stopped');
    assert.equal(stopAudit.details.complete, true);
    for (const entry of h.audit.records) {
      for (const key of Object.keys(entry.details)) {
        assert.ok(LOGIC_AUDIT_DETAIL_KEYS.includes(key), `unexpected audit detail key ${key}`);
      }
    }
  } finally {
    await h.service.dispose();
  }
});

test('authorization uses project token scope/controlAuthorizer; revoke and missing/global scope deny', async () => {
  const h = createHarness();
  try {
    const globalCtx = { ...h.ctx, scope: { level: 'global' }, liveAuthorize: () => ({ scope: { level: 'global' }, record: h.record, clientId: 7 }) };
    const deniedGlobal = await h.sessionAction('list', {}, { ctx: globalCtx });
    assert.equal(deniedGlobal.ok, false);
    assert.equal(deniedGlobal.error.code, LOGIC_ERROR_CODES.AUTHORIZATION_DENIED);
    assert.equal(deniedGlobal.error.details.reason, 'token-scope-required');
    assert.equal(deniedGlobal.executed, false);
    assert.equal(deniedGlobal.outcome, 'not-executed');

    // Live revocation immediately denies before enumeration.
    h.setLive(null);
    const before = h.enumerateCalls;
    const revoked = await h.open();
    assert.equal(revoked.ok, false);
    assert.equal(revoked.error.code, LOGIC_ERROR_CODES.AUTHORIZATION_DENIED);
    assert.equal(revoked.error.details.reason, 'authorization-revoked');
    assert.equal(h.enumerateCalls, before, 'revoked open does not enumerate');
    assert.equal(h.transportCalls, 0);
    h.setLive({ scope: SCOPE, record: h.record, clientId: 7 });

    // Explicit authorizer revoke for the project/subject denies too.
    h.authorizer.revoke(SCOPE, h.record, 7);
    const revoked2 = await h.open();
    assert.equal(revoked2.ok, false);
    assert.equal(revoked2.error.code, LOGIC_ERROR_CODES.AUTHORIZATION_DENIED);
    assert.equal(h.transportCalls, 0);

    // Fresh authorizer allows valid project scope.
    const h2 = createHarness();
    const opened = await h2.open();
    assert.equal(opened.ok, true, JSON.stringify(opened));
    await h2.service.dispose();
    // Body self-auth fields are rejected by shared face validation.
    const selfAuth = await h.open({ approved: true, grantRef: 'forged' });
    assert.equal(selfAuth.ok, false);
    assert.equal(selfAuth.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(selfAuth.error.details.reason, 'invalid-arguments');
  } finally {
    await h.service.dispose();
  }
});

test('audit preflight failure rejects before enumeration/transport/lock; stop is not blocked by preflight', async () => {
  const h = createHarness();
  try {
    h.audit.setFailPreflight(true);
    const denied = await h.open();
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, LOGIC_ERROR_CODES.AUDIT_UNAVAILABLE);
    assert.equal(denied.executed, false);
    assert.equal(denied.outcome, 'not-executed');
    assert.equal(h.enumerateCalls, 0, 'audit preflight precedes any device enumeration');
    assert.equal(h.transportCalls, 0);
    assert.equal(h.service.sessions().length, 0);
    assert.equal(h.lockOwnerCount(), 0);

    // Open normally, then make preflight fail: config rejects before touching the device.
    h.audit.setFailPreflight(false);
    const opened = await h.open();
    assert.equal(opened.ok, true);
    const sessionId = opened.value.sessionId;
    const fakeConfigs = h.fake.countRequests(0x20);
    h.audit.setFailPreflight(true);
    const configDenied = await h.captureAction('config', sessionId, { config: CONFIG });
    assert.equal(configDenied.ok, false);
    assert.equal(configDenied.error.code, LOGIC_ERROR_CODES.AUDIT_UNAVAILABLE);
    assert.equal(configDenied.executed, false);
    assert.equal(configDenied.outcome, 'not-executed');
    assert.equal(h.fake.countRequests(0x20), fakeConfigs, 'no LA_CONFIG sent when preflight fails');

    // STOP remains fail-safe: preflight is skipped and the device STOP is delivered.
    const stopsBefore = h.fake.countRequests(0x24);
    const stopped = await h.captureAction('stop', sessionId);
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(h.fake.countRequests(0x24), stopsBefore + 1);
  } finally {
    await h.service.dispose();
  }
});

test('stop audit write failure still performs STOP/capture finalization and returns logic/audit-unavailable with executed/outcome', async () => {
  const h = createHarness();
  try {
    const opened = await h.open();
    assert.equal(opened.ok, true);
    const sessionId = opened.value.sessionId;
    const started = await h.captureAction('start_stream', sessionId, { config: CONFIG });
    assert.equal(started.ok, true, JSON.stringify(started));
    h.fake.emitStream(fixtureBytes(24));
    await new Promise((resolve) => setTimeout(resolve, 10));
    h.audit.setFailRecord((entry) => entry.details?.logicCommand === 'stop');
    const stopped = await h.captureAction('stop', sessionId);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.AUDIT_UNAVAILABLE);
    assert.equal(stopped.error.details.reason, 'audit-unavailable');
    assert.equal(stopped.executed, true);
    assert.equal(stopped.outcome, 'succeeded');
    assert.equal(stopped.error.details.captureState, 'stream_stopped');
    assert.equal(stopped.error.details.stopOk, true);
    assert.equal(h.fake.countRequests(0x24), 1, 'DMA STOP was actually sent');
    const session = h.service.sessions()[0];
    assert.equal(session.captureState, 'stream_stopped');
    const status = await h.sessionAction('status', { sessionId, refresh: false });
    assert.equal(status.ok, true, 'session remains open/reconcilable after audit failure');
    assert.equal(status.value.complete, true);
    assert.equal(status.value.capture.bytesReceived, 24);
  } finally {
    await h.service.dispose();
  }
});

test('composite physical lease: same probe/device conflicts until close; existing serial session on same parent conflicts too', async () => {
  const h = createHarness();
  try {
    const first = await h.open();
    assert.equal(first.ok, true);
    const second = await h.open();
    assert.equal(second.ok, false);
    assert.equal(second.error.code, LOGIC_ERROR_CODES.LEASE_CONFLICT);
    assert.equal(second.error.details.reason, 'lease-conflict');
    assert.equal(h.transportCalls, 1, 'second open never constructed a transport');
    assert.equal(h.enumerateCalls, 2);
    const closed = await h.sessionAction('close', { sessionId: first.value.sessionId });
    assert.equal(closed.ok, true);
    assert.equal(closed.value.leaseReleased, true);
    const again = await h.open();
    assert.equal(again.ok, true, JSON.stringify(again));
    await h.sessionAction('close', { sessionId: again.value.sessionId });
  } finally {
    await h.service.dispose();
  }

  const existingSerial = {
    id: 'serial-session-1', sessionType: 'serial', path: 'COM23',
    stableId: 'USB\\VID_1209&PID_0001\\0123456789ABCDEF01234567',
    pnpId: 'USB\\VID_1209&PID_0001\\0123456789ABCDEF01234567',
  };
  const h2 = createHarness({ existingSessions: [existingSerial] });
  try {
    const conflict = await h2.open();
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, LOGIC_ERROR_CODES.LEASE_CONFLICT);
    assert.equal(conflict.error.details.reason, 'composite-device-busy');
    assert.equal(h2.transportCalls, 0, 'composite check happens before transport open');
    assert.equal(h2.service.sessions().length, 0);
  } finally {
    await h2.service.dispose();
  }

  const h3 = createHarness({ existingSessions: () => { throw new Error('registry down'); } });
  try {
    const failed = await h3.open();
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, LOGIC_ERROR_CODES.LEASE_CONFLICT);
    assert.equal(failed.error.details.reason, 'session-check-failed');
    assert.equal(h3.transportCalls, 0);
  } finally {
    await h3.service.dispose();
  }
});

test('device resolution fails closed: missing/ambiguous/missing-serial/enumeration-failure never pick first', async () => {
  const empty = createHarness({ devices: [] });
  try {
    const result = await empty.open();
    assert.equal(result.ok, false);
    assert.equal(result.error.code, LOGIC_ERROR_CODES.DEVICE_UNKNOWN);
    assert.equal(empty.transportCalls, 0);
  } finally {
    await empty.service.dispose();
  }

  const multi = createHarness({ devices: [sampleDevice(), sampleDeviceB()] });
  try {
    const ambiguous = await multi.sessionAction('open');
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.error.code, LOGIC_ERROR_CODES.DEVICE_AMBIGUOUS);
    assert.equal(ambiguous.error.details.count, 2);
    assert.equal(multi.transportCalls, 0);
    const selected = await multi.open({ deviceRef: `skylight-probe:${SERIAL_B}` });
    assert.equal(selected.ok, true, JSON.stringify(selected));
    assert.equal(selected.value.serialNumber, SERIAL_B);
    assert.equal(selected.value.deviceRef, `skylight-probe:${SERIAL_B}`);
  } finally {
    await multi.service.dispose();
  }

  const invalid = createHarness({ devices: [{ ...sampleDevice(), serialNumber: null }] });
  try {
    const result = await invalid.sessionAction('open');
    assert.equal(result.ok, false);
    assert.equal(result.error.code, LOGIC_ERROR_CODES.DEVICE_UNKNOWN);
    assert.equal(result.error.details.reason, 'serial-invalid');
    assert.equal(invalid.transportCalls, 0);
  } finally {
    await invalid.service.dispose();
  }

  const broken = createHarness();
  broken.setFailEnumerate(true);
  try {
    const result = await broken.open();
    assert.equal(result.ok, false);
    assert.equal(result.error.code, LOGIC_ERROR_CODES.DEVICE_UNKNOWN);
    assert.equal(result.error.details.reason, 'enumeration-failed');
    assert.equal(broken.transportCalls, 0);
    assert.ok(broken.audit.records.some((entry) => entry.details.logicCommand === 'open' && entry.outcome === 'failed'));
  } finally {
    await broken.service.dispose();
  }
});

test('preconditions reject stale revision/expectedDeviceRef for writes but STOP ignores them and releases dirty capture', async () => {
  const h = createHarness({ fakeOptions: { stopBehavior: 'timeout' } }, {});
  // Set explicit small stop timeout for the dirty-stop step.
  await h.service.dispose();
  const fake = createFakeProbeTransport({ stopBehavior: 'timeout' });
  const audit = createAudit();
  const authorizer = createControlAuthorizer();
  const lock = new PhysicalPortLock();
  let transportCalls = 0;
  const service = new LogicAnalyzerService({
    enumerateDevices: async () => [sampleDevice()],
    transportFactory: async () => { transportCalls += 1; return fake.transport; },
    physicalPortLock: lock,
    sessions: { listSessions: () => [] },
    audit,
    controlAuthorizer: authorizer,
    sessionOptions: { readPollMs: 2, stopTimeoutMs: 60, commandTimeoutMs: 80 },
  });
  const record = Object.freeze({ kind: 'mcp', agent: 'agent-1', projectKey: PROJECT, pid: 4242, createdAt: 1 });
  const live = { scope: SCOPE, record, clientId: 7 };
  const ctx = { scope: SCOPE, controlAuthorizer: authorizer, clientRecord: record, clientId: 7, liveAuthorize: () => live };
  const run = (action, params) => service.command({ ctx, action, params, client: { kind: 'mcp', pid: 4242, name: 'logic-test' } });
  try {
    const opened = await run(LOGIC_TOOL_ACTIONS.logic_session, { projectKey: PROJECT, action: 'open', deviceRef: DEVICE_REF });
    assert.equal(opened.ok, true);
    const sessionId = opened.value.sessionId;
    const configured = await run(LOGIC_TOOL_ACTIONS.logic_capture, { projectKey: PROJECT, action: 'config', sessionId, config: CONFIG });
    assert.equal(configured.ok, true);
    assert.equal(configured.value.revision, 1);
    const stale = await run(LOGIC_TOOL_ACTIONS.logic_capture, { projectKey: PROJECT, action: 'config', sessionId, config: CONFIG, revision: 0 });
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, LOGIC_ERROR_CODES.LEASE_CONFLICT);
    assert.equal(stale.error.details.reason, 'revision-mismatch');
    const wrongDevice = await run(LOGIC_TOOL_ACTIONS.logic_capture, { projectKey: PROJECT, action: 'start_burst', sessionId, config: CONFIG, expectedDeviceRef: 'skylight-probe:ffffffffffffffffffffffff' });
    assert.equal(wrongDevice.ok, false);
    assert.equal(wrongDevice.error.code, LOGIC_ERROR_CODES.LEASE_CONFLICT);
    assert.equal(wrongDevice.error.details.reason, 'device-ref-mismatch');
    const wrongLease = await run(LOGIC_TOOL_ACTIONS.logic_capture, { projectKey: PROJECT, action: 'start_burst', sessionId, config: CONFIG, leaseId: 'wrong' });
    assert.equal(wrongLease.ok, false);
    assert.equal(wrongLease.error.details.reason, 'lease-mismatch');
    const started = await run(LOGIC_TOOL_ACTIONS.logic_capture, { projectKey: PROJECT, action: 'start_stream', sessionId, config: CONFIG, revision: 1, leaseId: opened.value.leaseId, expectedDeviceRef: DEVICE_REF });
    assert.equal(started.ok, true, JSON.stringify(started));
    fake.emitStream(fixtureBytes(8));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // First STOP times out and leaves capture dirty/writeBlocked.
    const timedOut = await run(LOGIC_TOOL_ACTIONS.logic_capture, { projectKey: PROJECT, action: 'stop', sessionId });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error.code, LOGIC_ERROR_CODES.TIMEOUT);
    assert.equal(service.sessions()[0].captureState, 'unknown');
    const blockedStart = await run(LOGIC_TOOL_ACTIONS.logic_capture, { projectKey: PROJECT, action: 'start_stream', sessionId, config: CONFIG });
    assert.equal(blockedStart.ok, false);
    assert.equal(blockedStart.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    // Fail-safe STOP works even though compile state is dirty/writeBlocked and uses no revision.
    fake.opts.stopBehavior = 'ok';
    const stopsBefore = fake.countRequests(0x24);
    const stopped = await run(LOGIC_TOOL_ACTIONS.logic_capture, { projectKey: PROJECT, action: 'stop', sessionId });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.captureState, 'stream_stopped');
    assert.equal(fake.countRequests(0x24), stopsBefore + 1);
    assert.equal(service.sessions()[0].captureState, 'stream_stopped');
    assert.equal(transportCalls, 1);
  } finally {
    await service.dispose();
  }
});

test('session visibility is project-scoped and close/audit binding cannot leak across projects', async () => {
  const h = createHarness();
  try {
    const opened = await h.open();
    assert.equal(opened.ok, true);
    const sessionId = opened.value.sessionId;
    const ownList = await h.sessionAction('list');
    assert.equal(Object.hasOwn(ownList.value.sessions[0], 'projectKey'), false);
    const otherScope = { level: 'project', projectKey: 'other' };
    const otherRecord = Object.freeze({ kind: 'mcp', agent: 'agent-2', projectKey: 'other', pid: 99, createdAt: 1 });
    const otherCtx = {
      scope: otherScope,
      controlAuthorizer: h.authorizer,
      clientRecord: otherRecord,
      clientId: 8,
      liveAuthorize: () => ({ scope: otherScope, record: otherRecord, clientId: 8 }),
    };
    const otherList = await h.run(LOGIC_TOOL_ACTIONS.logic_session, { projectKey: 'other', action: 'list' }, { ctx: otherCtx });
    assert.equal(otherList.ok, true);
    assert.equal(otherList.value.sessions.length, 0);
    const otherStatus = await h.run(LOGIC_TOOL_ACTIONS.logic_session, { projectKey: 'other', action: 'status', sessionId }, { ctx: otherCtx });
    assert.equal(otherStatus.ok, false);
    assert.equal(otherStatus.error.code, LOGIC_ERROR_CODES.SESSION_UNKNOWN);
    assert.equal(otherStatus.value, undefined);
    assert.equal(JSON.stringify(otherStatus).includes(PROJECT), false);
    const closed = await h.sessionAction('close', { sessionId });
    assert.equal(closed.ok, true);
    const closedAudit = h.audit.records.find((entry) => entry.details.logicCommand === 'close');
    assert.equal(closedAudit.project, PROJECT);
  } finally {
    await h.service.dispose();
  }
});

test('persistent HostAuditLog accepts logic actions/sessionType, keeps scalar booleans and drops paths/samples/unknown keys', async () => {
  let document;
  const store = {
    async read() { return document === undefined ? undefined : structuredClone(document); },
    async write(value) { document = structuredClone(value); },
  };
  const log = new HostAuditLog({ documentStore: store, now: () => 1_700_000_000_000 });
  h_audit_whitelist: {
    assert.equal(HOST_AUDIT_DETAIL_KEYS.length, 6);
    assert.ok(LOGIC_AUDIT_DETAIL_KEYS.includes('deviceRef'));
    assert.ok(LOGIC_AUDIT_DETAIL_KEYS.includes('integrityOk'));
  }
  const saved = await log.record({
    client: { kind: 'mcp', pid: 321, name: 'agent-x' },
    sessionId: 'logic-1',
    sessionType: 'logic',
    project: PROJECT,
    action: LOGIC_TOOL_ACTIONS.logic_capture,
    outcome: 'succeeded',
    details: {
      logicCommand: 'start_burst', action: LOGIC_TOOL_ACTIONS.logic_capture, outcome: 'succeeded',
      executed: true, deviceRef: DEVICE_REF, revision: 2, leaseId: 'lease-1',
      captureId: 'cap-1', captureState: 'burst_done', width: 16, targetReset: true, com23Disabled: true,
      integrityOk: true, complete: false, truncated: true, pssi_ovr_count: 1, badFrames: 2, firmwareStatus: 3,
      // Forbidden / unknown values must be dropped by the whitelist.
      path: '\\\\?\\usb#vid_1209&pid_0001&mi_05#abc#{}',
      interfacePath: '\\\\?\\usb#vid_1209&pid_0001&mi_05#abc#{}',
      dataBase64: 'AQIDBA==',
      samples: [1, 2, 3],
      token: 'secret-token-value',
      nested: { path: 'x' },
    },
  });
  assert.equal(saved.sessionType, 'logic');
  assert.equal(saved.project, PROJECT);
  assert.equal(saved.details.logicCommand, 'start_burst');
  assert.equal(saved.details.executed, true);
  assert.equal(saved.details.targetReset, true);
  assert.equal(saved.details.com23Disabled, true);
  assert.equal(saved.details.integrityOk, true);
  assert.equal(saved.details.complete, false);
  assert.equal(saved.details.truncated, true);
  assert.equal(saved.details.pssi_ovr_count, 1);
  assert.equal(saved.details.badFrames, 2);
  assert.equal(saved.details.firmwareStatus, 3);
  assert.equal('path' in saved.details, false);
  assert.equal('interfacePath' in saved.details, false);
  assert.equal('dataBase64' in saved.details, false);
  assert.equal('samples' in saved.details, false);
  assert.equal('token' in saved.details, false);
  assert.equal('nested' in saved.details, false);
  assert.equal(JSON.stringify(document).includes('usb#vid'), false);
  assert.equal(JSON.stringify(document).includes('secret-token-value'), false);
  await log.ensureWritable();
});

test('audit retains numeric firmwareStatus from a firmware rejection', async () => {
  const h = createHarness({ fakeOptions: { startErrorStatus: SKY_STATUS.BAD_STATE } });
  try {
    const opened = await h.open();
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const sessionId = opened.value.sessionId;
    const failed = await h.captureAction('start_burst', sessionId, { config: CONFIG });
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.equal(failed.error.details.firmwareStatus, SKY_STATUS.BAD_STATE);
    assert.equal(failed.executed, true);
    assert.equal(failed.outcome, 'failed');
    const record = h.audit.records.find((entry) => entry.action === LOGIC_TOOL_ACTIONS.logic_capture
      && entry.details?.logicCommand === 'start_burst'
      && entry.details?.firmwareStatus === SKY_STATUS.BAD_STATE);
    assert.ok(record, JSON.stringify(h.audit.records));
    assert.equal(typeof record.details.firmwareStatus, 'number');
    assert.equal(record.details.reason, 'firmware-bad-state');
  } finally {
    await h.service.dispose();
  }
});

test('update lease gate blocks logic writes except fail-safe stop; read/edges stay available', () => {
  assert.equal(isUpdateBlockedAction(LOGIC_TOOL_ACTIONS.logic_session, { action: 'open' }), true);
  assert.equal(isUpdateBlockedAction(LOGIC_TOOL_ACTIONS.logic_session, { action: 'close' }), true);
  assert.equal(isUpdateBlockedAction(LOGIC_TOOL_ACTIONS.logic_capture, { action: 'config' }), true);
  assert.equal(isUpdateBlockedAction(LOGIC_TOOL_ACTIONS.logic_capture, { action: 'start_burst' }), true);
  assert.equal(isUpdateBlockedAction(LOGIC_TOOL_ACTIONS.logic_capture, { action: 'start_stream' }), true);
  assert.equal(isUpdateBlockedAction(LOGIC_TOOL_ACTIONS.logic_capture, { action: 'stop' }), false);
  assert.equal(isUpdateBlockedAction(LOGIC_TOOL_ACTIONS.logic_read, { action: 'samples' }), false);
  assert.equal(isUpdateBlockedAction(LOGIC_TOOL_ACTIONS.logic_edges, { action: 'measure' }), false);
});

test('maxSessions bounds concurrently open logic sessions without touching a second device', async () => {
  const h = createHarness({ devices: [sampleDevice(), sampleDeviceB()], maxSessions: 1 });
  try {
    const first = await h.open();
    assert.equal(first.ok, true, JSON.stringify(first));
    const second = await h.sessionAction('open', { deviceRef: `skylight-probe:${SERIAL_B}` });
    assert.equal(second.ok, false, JSON.stringify(second));
    assert.equal(second.error.code, LOGIC_ERROR_CODES.BUSY);
    assert.equal(second.error.details?.reason, 'too-many-sessions');
    assert.equal(second.executed, false);
    assert.equal(h.transportCalls, 1);
    await h.sessionAction('close', { sessionId: first.value.sessionId });
  } finally {
    await h.service.dispose();
  }
});

test('capture rechecks device control and live project after audit preflight before any write', async () => {
  for (const revoke of [h => h.authorizer.revoke(SCOPE, h.record, 7), h => h.setLive(null)]) {
    const h = createHarness();
    try {
      const { sessionId } = (await h.open()).value;
      const before = h.fake.writes.length;
      h.audit.ensureWritable = async () => { revoke(h); return true; };
      const result = await h.captureAction('start_stream', sessionId, { config: CONFIG });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, LOGIC_ERROR_CODES.AUTHORIZATION_DENIED);
      assert.equal(result.executed, false);
      assert.equal(h.fake.writes.length, before);
    } finally { await h.service.dispose(); }
  }
});

test('device grant expiry during preflight blocks all capture effects and is audited', async () => {
  let now = 100;
  const h = createHarness({ authorizer: createControlAuthorizer({ now: () => now, ttlMs: 50 }) });
  try {
    const { sessionId } = (await h.open()).value;
    const before = h.fake.writes.length;
    h.audit.ensureWritable = async () => { now += 51; return true; };
    const result = await h.captureAction('start_burst', sessionId, { config: CONFIG });
    assert.equal(result.error.code, LOGIC_ERROR_CODES.AUTHORIZATION_DENIED);
    assert.equal(result.error.details.reason, 'grant-expired');
    assert.equal(result.executed, false);
    assert.equal(h.fake.writes.length, before);
    assert.equal(h.audit.records.at(-1).outcome, 'blocked');
  } finally { await h.service.dispose(); }
});

test('failed initialization with restart-required handles keeps the physical reservation through dispose', async () => {
  const h = createHarness();
  h.fake.transport.open = () => { throw new Error('initialization failed'); };
  h.fake.transport.resourceStatus = () => ({ resourceReclaim: 'requires-process-restart' });
  assert.equal((await h.open()).ok, false);
  assert.equal(h.service.sessions().length, 1);
  assert.equal((await h.open()).error.code, LOGIC_ERROR_CODES.LEASE_CONFLICT);
  assert.equal(h.transportCalls, 1);
  await h.service.dispose();
  assert.equal(h.service.sessions().length, 1);
});
