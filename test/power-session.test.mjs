import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMK850_COMMAND_IDS } from '../host/power-emk850-codec.js';
import { createEmk850Adapter, normalizePowerDevice } from '../host/power-emk850-adapter.js';
import { PowerSession } from '../host/power-session.js';
import {
  createFakeTransport,
  currentFrame,
  emkResponder,
  fakeDevice,
  pausedVersionChunks,
  voltageFrame,
  loadEmkFixture,
  hexBytes,
} from './power-test-helpers.mjs';

const adapter = createEmk850Adapter();

function makeSession({
  responder = emkResponder(),
  commandTimeoutMs = 50,
  handshakeTimeoutMs = 50,
  projectKey = 'project-test',
  rawCapacity = 64,
} = {}) {
  const transport = createFakeTransport({ responder });
  let mono = 0;
  const session = new PowerSession({
    sessionId: 'power-test-session',
    scope: { level: 'project', projectKey },
    projectKey,
    device: normalizePowerDevice(fakeDevice()),
    adapter,
    transport,
    commandTimeoutMs,
    handshakeTimeoutMs,
    monotonicNow: () => mono,
    rawCapacity,
    maxEvents: 32,
    now: () => 1_700_000_000_000,
  });
  return {
    session,
    transport,
    advance(ms) { mono += ms; },
    setMono(ms) { mono = ms; },
  };
}

test('session: open performs only the read-only 0x10 handshake before capabilities are enabled', async () => {
  const { session, transport } = makeSession();
  const opened = await session.initialize();
  assert.equal(opened.ok, true);
  assert.equal(session.state, 'open');
  assert.equal(session.linkState, 'ready');
  assert.deepEqual(transport.writes.map((bytes) => bytes.join(',')), ['237,253,2,16,0']);
  assert.equal(session.firmware.known, true);
  assert.equal(session.firmware.firmwareCode, '240903');
  assert.equal(session.capabilities.supportsExtendedStart, false);
  assert.equal(session.capabilities.supportsFaultInfo, false);
  for (const bytes of transport.writes) {
    const id = bytes[3];
    assert.equal([0x73, 0x5F, 0xFB, 0xFC, 0xF9, 0xFA, 0x64, 0x6A].includes(id), false);
  }
  const status = await session.queryStatus();
  assert.equal(status.ok, true);
  assert.equal(status.value.leaseId, session.leaseId);
  assert.equal(status.value.revision, 0);
  await session.close();
  assert.equal(session.state, 'closed');
  assert.equal(transport.closeCount, 1);
});

test('session: command timeout marks output unknown, never retries, and blocks writes until explicit status query', async () => {
  const silence = new Set([EMK850_COMMAND_IDS.ONE_KEY_START]);
  const { session, transport } = makeSession({ responder: emkResponder({ silence }), commandTimeoutMs: 20 });
  await session.initialize();
  const timedOut = await session.start({ voltage: '9.6' });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'power/timeout');
  assert.equal(timedOut.executed, true);
  assert.equal(timedOut.outcome, 'unknown');
  assert.equal(timedOut.error.details.outputState, 'unknown');
  assert.equal(session.outputState, 'unknown');
  assert.equal(session.writeBlocked, true);
  assert.equal(transport.writes.length, 2, 'version handshake + exactly one start write; no retry');
  assert.equal(transport.writes[1].join(','), '237,253,4,115,96,0,0');

  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(transport.writes.length, 2, 'timeout timer must not trigger an automatic retry');

  const blocked = await session.setVoltage({ voltage: '5.0' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'power/state-unknown');
  assert.equal(transport.writes.length, 2, 'blocked write must not reach the transport');

  silence.delete(EMK850_COMMAND_IDS.ONE_KEY_START);
  const status = await session.queryStatus();
  assert.equal(status.ok, true);
  assert.equal(status.value.writeBlocked, false);
  assert.equal(transport.writes.length, 3);
  assert.equal(transport.writes[2].join(','), '237,253,2,16,0');
  const next = await session.setVoltage({ voltage: '5.0' });
  assert.equal(next.ok, true);
  assert.equal(transport.writes.length, 4);
  assert.equal(session.outputState, 'on');
});

test('session: disconnect marks state unknown, blocks further writes and never reconnects/replays', async () => {
  const transportRef = { current: null };
  const responder = async (bytes) => {
    if (bytes[3] === EMK850_COMMAND_IDS.VERSION_QUERY) return await emkResponder()(bytes);
    if (bytes[3] === EMK850_COMMAND_IDS.ONE_KEY_START) {
      transportRef.current.emitClose('cable-unplugged');
      return null;
    }
    return null;
  };
  const { session, transport } = makeSession({ responder, commandTimeoutMs: 50 });
  transportRef.current = transport;
  await session.initialize();
  const result = await session.start({ voltage: '9.6' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'power/disconnected');
  assert.equal(result.executed, true);
  assert.equal(result.outcome, 'unknown');
  assert.equal(session.outputState, 'unknown');
  assert.equal(session.linkState, 'disconnected');
  assert.equal(session.writeBlocked, true);
  const writesAfter = transport.writes.length;
  const again = await session.stopOutput();
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'power/disconnected');
  assert.equal(transport.writes.length, writesAfter, 'no write after disconnect');
  assert.equal(transport.openCount, 1, 'must not reconnect automatically');
});

test('session: stop_output is one explicit call sending 0x5F once and is idempotent', async () => {
  const { session, transport } = makeSession();
  await session.initialize();
  const stopped = await session.stopOutput();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.outputState, 'off');
  assert.equal(transport.writes.length, 2);
  assert.equal(transport.writes[1].join(','), '237,253,2,95,0');
  const revisionAfterFirst = session.revision;
  const stoppedAgain = await session.stopOutput();
  assert.equal(stoppedAgain.ok, true);
  assert.equal(stoppedAgain.value.outputState, 'off');
  assert.equal(session.revision, revisionAfterFirst, 'second stop is idempotent and does not bump revision');
  assert.equal(transport.writes.length, 3);
  assert.equal(transport.writes[2].join(','), '237,253,2,95,0');
  const events = session.readEvents({ limit: 20 });
  assert.equal(events.ok, true);
  const outputEvents = events.value.events.filter((event) => event.type === 'control-output');
  assert.equal(outputEvents.length, 2);
  assert.equal(outputEvents[0].data.command, 'stop_output');
  assert.equal(outputEvents[0].data.outputState, 'off');
});

test('session: pause/resume/set_rate/voltage_upload send only whitelisted telemetry commands and emit discontinuities', async () => {
  const { session, transport, advance } = makeSession();
  await session.initialize();
  advance(5);
  assert.equal((await session.pause()).ok, true);
  advance(5);
  assert.equal((await session.resume()).ok, true);
  advance(5);
  assert.equal((await session.setRate(250)).ok, true);
  advance(5);
  assert.equal((await session.setVoltageUpload(true)).ok, true);
  assert.equal((await session.setVoltageUpload(false)).ok, true);
  assert.equal(session.rateHz, 250);
  assert.equal(session.paused, false);
  assert.deepEqual(transport.writes.map((bytes) => bytes.join(',')), [
    '237,253,2,16,0',
    '237,253,2,112,0',
    '237,253,2,113,0',
    '237,253,4,245,250,0,0',
    '237,253,2,247,0',
    '237,253,2,248,0',
  ]);
  const reasons = session.stream.gaps().filter((gap) => gap.kind === 'discontinuity').map((gap) => gap.reason);
  assert.deepEqual(reasons, ['pause', 'resume', 'rate-change']);
  const events = session.readEvents({ limit: 50 }).value.events;
  assert.ok(events.some((event) => event.type === 'discontinuity' && event.data.reason === 'rate-change'));
  assert.equal((await session.setRate(0)).ok, false);
  assert.equal((await session.setRate(10001)).ok, false);
  assert.equal(transport.writes.length, 6, 'invalid rate must not reach the transport');
});

test('session: writes are single-flight serialized in call order', async () => {
  const observed = [];
  const responder = emkResponder({
    onCommand: async (bytes) => {
      observed.push(bytes.join(','));
      await new Promise((resolve) => setTimeout(resolve, bytes[3] === 0x70 ? 15 : 1));
      return undefined;
    },
  });
  const { session, transport } = makeSession({ responder, commandTimeoutMs: 200 });
  await session.initialize();
  observed.length = 0;
  const results = await Promise.all([
    session.pause(),
    session.setRate(200),
    session.setVoltageUpload(true),
  ]);
  assert.equal(results.every((result) => result.ok === true), true);
  assert.deepEqual(transport.writes.map((bytes) => bytes.join(',')), [
    '237,253,2,16,0',
    '237,253,2,112,0',
    '237,253,4,245,200,0,0',
    '237,253,2,247,0',
  ]);
  assert.deepEqual(observed, [
    '237,253,2,112,0',
    '237,253,4,245,200,0,0',
    '237,253,2,247,0',
  ]);
});

test('session: paused 0x10 version response with 64B stale RAM before/after resyncs ED FD + LEN', async () => {
  const responder = emkResponder({ versionChunks: pausedVersionChunks() });
  const { session, transport } = makeSession({ responder });
  const opened = await session.initialize();
  assert.equal(opened.ok, true);
  assert.equal(session.firmware.raw, 'PA-EMK850+-KL-24090301-00000000');
  assert.equal(session.capabilities.minimalReadOnly, false);
  await session.pause();
  const status = await session.queryStatus({ refresh: true });
  assert.equal(status.ok, true);
  assert.equal(status.value.queried, true);
  assert.equal(status.value.query.ok, true);
  const filtered = session.stream.stats().filtered;
  assert.ok(filtered['dirty-packet'] >= 2, 'stale RAM before/after must be counted as dirty, not parsed');
  assert.equal(session.state, 'open');
  assert.equal(transport.writes.length, 3, 'version + pause + refresh version');
});

test('session: stream samples pair by alignment slot and are readable through session raw/bucket APIs', async () => {
  const { session, transport, setMono } = makeSession();
  await session.initialize();
  setMono(10);
  transport.emitData(currentFrame([100000]));
  transport.emitData(voltageFrame([960]));
  setMono(20);
  transport.emitData(currentFrame([200000]));
  transport.emitData(voltageFrame([970]));
  const raw = session.readRaw({ limit: 10 });
  assert.equal(raw.ok, true);
  assert.equal(raw.value.samples.length, 4);
  assert.deepEqual(raw.value.samples.map((sample) => sample.channel), ['current', 'voltage', 'current', 'voltage']);
  assert.equal(raw.value.samples[0].value, 1);
  assert.equal(raw.value.samples[1].value, 9.6);
  const buckets = session.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(buckets.ok, true);
  const bucket = buckets.value.buckets[0];
  assert.equal(bucket.current.count, 2);
  assert.equal(bucket.voltage.count, 2);
  assert.equal(bucket.power.count, 2);
  assert.equal(bucket.power.min, 9.6);
  assert.equal(bucket.power.max, 19.4);
  // Decoder-reported dirty/filter counts flow into stream audit counts.
  transport.emitData(Uint8Array.from([0xED, 0xFD, 0x06, 0x63, 0, 0, 0, 0, 0x01]));
  assert.ok(session.stream.stats().filtered['zero-voltage-glitch'] >= 1);
});

test('session: unknown firmware downgrades to minimal read-only and blocks writes', async () => {
  const { session, transport } = makeSession({ responder: emkResponder({ version: 'FOREIGN-FIRMWARE-1' }) });
  const opened = await session.initialize();
  assert.equal(opened.ok, true);
  assert.equal(session.capabilities.minimalReadOnly, true);
  assert.deepEqual([...session.capabilities.commands], ['version']);
  const pause = await session.pause();
  assert.equal(pause.ok, false);
  assert.equal(pause.error.code, 'power/unsupported');
  const start = await session.start({ voltage: '9.6' });
  assert.equal(start.ok, false);
  assert.equal(start.error.code, 'power/unsupported');
  assert.equal(transport.writes.length, 1, 'only the version handshake was written');
  const raw = session.readRaw({});
  assert.equal(raw.ok, true);
  const buckets = session.readBuckets({});
  assert.equal(buckets.ok, true);
  const events = session.readEvents({});
  assert.equal(events.ok, true);
});

test('session: malformed binary version is treated as unknown/minimal read-only', async () => {
  const badVersion = [0x00, 0x01, 0xFF, 0x10];
  const { session } = makeSession({ responder: emkResponder({ versionChunks: [[0xED, 0xFD, 0x06, 0x11, ...badVersion, 0x00]] }) });
  const opened = await session.initialize();
  assert.equal(opened.ok, true);
  assert.equal(session.firmware.malformed, true);
  assert.equal(session.firmware.known, false);
  assert.equal(session.capabilities.minimalReadOnly, true);
});


test('session: timeout then fail-safe stop_output sends 0x5F once; other writes remain blocked', async () => {
  const silence = new Set([EMK850_COMMAND_IDS.ONE_KEY_START]);
  const { session, transport } = makeSession({ responder: emkResponder({ silence }), commandTimeoutMs: 20 });
  await session.initialize();
  const timedOut = await session.start({ voltage: '9.6' });
  assert.equal(timedOut.error.code, 'power/timeout');
  assert.equal(session.writeBlocked, true);
  assert.equal(session.outputState, 'unknown');
  assert.equal(transport.writes.length, 2);
  const stopped = await session.stopOutput({ client: { kind: 'mcp', pid: 777, name: 'fail-safe-caller' } });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.outputState, 'off');
  assert.equal(transport.writes.length, 3, 'exactly one explicit stop write; no automatic retry');
  assert.equal(transport.writes[2].join(','), '237,253,2,95,0');
  assert.equal(session.writeBlocked, true, 'other writes stay blocked after fail-safe stop');
  const blocked = await session.setVoltage({ voltage: '5.0' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'power/state-unknown');
  assert.equal(transport.writes.length, 3);
});

test('session: sanitized fixture replay covers handshake, sample pairs, legal 0V and dirty/glitch rejects', async () => {
  const fixture = loadEmkFixture();
  const { session, transport } = makeSession({
    responder: emkResponder({ version: fixture.version.string }),
  });
  const opened = await session.initialize();
  assert.equal(opened.ok, true);
  assert.equal(session.firmware.raw, fixture.version.string);
  transport.emitData(hexBytes(fixture.samples.current14.frameHex));
  transport.emitData(hexBytes(fixture.samples.voltage14.frameHex));
  const raw = session.readRaw({ limit: 100 });
  assert.equal(raw.ok, true);
  assert.equal(raw.value.samples.length, 28);
  const buckets = session.readBuckets({ fromMs: 0, toMs: 1000, bucketMs: 1000 });
  assert.equal(buckets.ok, true);
  const bucket = buckets.value.buckets[0];
  assert.equal(bucket.current.count, 14);
  assert.equal(bucket.voltage.count, 14);
  assert.equal(bucket.power.count, 14);
  assert.equal(bucket.pairedCount, 14);

  transport.emitData(hexBytes(fixture.samples.legalZeroVolt.frameHex));
  transport.emitData(hexBytes(fixture.samples.dirtySlot.frameHex));
  transport.emitData(hexBytes(fixture.samples.zeroVoltageGlitch.frameHex));
  const after = session.readRaw({ limit: 100 });
  assert.equal(after.value.samples.some((sample) => sample.channel === 'voltage' && sample.raw === 0), true);
  assert.ok(session.stream.stats().filtered['zero-voltage-glitch'] >= 1);
  assert.ok(session.stream.stats().filtered['bad-tail'] >= 1);
});
