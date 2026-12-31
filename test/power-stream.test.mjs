import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMK850_PROFILE, createEmk850Adapter, normalizePowerDevice } from '../host/power-emk850-adapter.js';
import { createPowerAnalyzerStream } from '../host/power-analyzer-stream.js';
import { createPowerEventRing } from '../host/power-event-ring.js';
import { PowerSession } from '../host/power-session.js';
import {
  concatBytes,
  createFakeTransport,
  currentFrame,
  emkResponder,
  fakeDevice,
  voltageFrame,
} from './power-test-helpers.mjs';

const adapter = createEmk850Adapter();

function makeStream(options = {}) {
  let nowMs = 0;
  const classified = (input) => adapter.classifySample(input);
  const stream = createPowerAnalyzerStream({
    profile: EMK850_PROFILE,
    now: () => nowMs,
    sessionStartAt: 0,
    rateHz: 100,
    rawCapacity: 64,
    maxEvents: 64,
    classifySample: classified,
    ...options,
  });
  return {
    stream,
    advance(ms) { nowMs += ms; },
    set(ms) { nowMs = ms; },
    get nowMs() { return nowMs; },
  };
}

function makePowerSession({
  responder = emkResponder(),
  commandTimeoutMs = 50,
  handshakeTimeoutMs = 50,
  projectKey = 'project-power-stream-test',
  rawCapacity = 64,
} = {}) {
  const transport = createFakeTransport({ responder });
  let mono = 0;
  const session = new PowerSession({
    sessionId: 'power-stream-test-session',
    scope: { level: 'project', projectKey },
    projectKey,
    device: normalizePowerDevice(fakeDevice()),
    adapter,
    transport,
    commandTimeoutMs,
    handshakeTimeoutMs,
    monotonicNow: () => mono,
    rawCapacity,
    maxEvents: 64,
    now: () => 1_700_000_000_000,
  });
  return {
    session,
    transport,
    advance(ms) { mono += ms; },
    setMono(ms) { mono = ms; },
  };
}

test('stream: ring wraps at fixed capacity and expires old raw cursors structurally', () => {
  const { stream } = makeStream({ rawCapacity: 4 });
  stream.ingestSamples('current', [100000, 110000, 120000, 130000, 140000, 150000], 0);
  const stats = stream.stats();
  assert.equal(stats.rawSize, 4);
  assert.equal(stats.rawCapacity, 4);
  assert.equal(stats.rawOldestSeq, 3);
  assert.equal(stats.rawNewestSeq, 6);
  assert.equal(stats.overwritten, 2);

  const expired = stream.readRaw({ afterSeq: 0 });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'power/cursor-expired');
  assert.equal(expired.error.details.cursor, 0);
  assert.equal(expired.error.details.oldestSeq, 3);

  const kept = stream.readRaw({ afterSeq: 2, limit: 10 });
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.value.samples.map((sample) => sample.seq), [3, 4, 5, 6]);
  assert.equal(kept.value.samples[0].raw, 120000);
  assert.equal(kept.value.samples[0].value, 1.2);
  assert.equal(kept.value.samples[0].unit, 'mA');
  assert.equal(kept.value.dropped, 0);
  assert.equal(kept.value.overwritten, 2);
});

test('stream: raw view is validated pre-bucket samples; buckets carry min/max/avg/sum/count, first/last, voltage and power', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000], 0);
  stream.ingestSamples('voltage', [960], 0);
  stream.ingestSamples('current', [200000], 100);
  stream.ingestSamples('voltage', [970], 100);
  stream.ingestSamples('current', [300000], 110);
  stream.ingestSamples('voltage', [980], 110);

  const raw = stream.readRaw({ limit: 100 });
  assert.equal(raw.ok, true);
  assert.equal(raw.value.samples.length, 6);
  assert.ok(raw.value.samples.every((sample) => typeof sample.raw === 'number' && typeof sample.value === 'number'));
  assert.deepEqual(raw.value.samples.map((sample) => sample.channel).slice(0, 2), ['current', 'voltage']);

  const bucketsResult = stream.readBuckets({ fromMs: 0, toMs: 200, bucketMs: 100 });
  assert.equal(bucketsResult.ok, true);
  const buckets = bucketsResult.value.buckets;
  assert.equal(buckets.length, 2);
  const first = buckets[0];
  assert.equal(first.startMs, 0);
  assert.equal(first.endMs, 100);
  assert.equal(first.widthMs, 100);
  assert.equal(first.current.count, 1);
  assert.equal(first.current.min, 1);
  assert.equal(first.current.max, 1);
  assert.equal(first.current.avg, 1);
  assert.equal(first.current.sum, 1);
  assert.equal(first.current.unit, 'mA');
  assert.equal(first.current.scale, 100000);
  assert.deepEqual(first.current.raw, { min: 100000, max: 100000, sum: 100000 });
  assert.equal(first.voltage.min, 9.6);
  assert.equal(first.voltage.max, 9.6);
  assert.equal(first.voltage.unit, 'V');
  assert.equal(first.power.count, 1);
  assert.equal(first.power.min, 9.6);
  assert.equal(first.power.avg, 9.6);
  assert.equal(first.power.unit, 'mW');
  assert.equal(first.pairedCount, 1);
  assert.equal(first.first.currentRaw, 100000);
  assert.equal(first.first.voltageRaw, 960);
  assert.equal(first.first.powerMw, 9.6);
  assert.equal(first.last.currentMa, 1);
  assert.equal(first.last.voltageV, 9.6);

  const second = buckets[1];
  assert.equal(second.current.count, 2);
  assert.equal(second.current.min, 2);
  assert.equal(second.current.max, 3);
  assert.equal(second.current.sum, 5);
  assert.equal(second.current.avg, 2.5);
  assert.equal(second.voltage.count, 2);
  assert.equal(second.voltage.min, 9.7);
  assert.equal(second.voltage.max, 9.8);
  assert.equal(second.power.count, 2);
  // 9.7V*2mA=19.4mW, 9.8V*3mA=29.4mW
  assert.equal(second.power.min, 19.4);
  assert.equal(second.power.max, 29.4);
  assert.equal(second.power.avg, 24.4);
  assert.equal(second.power.sum, 48.8);
  assert.equal(second.pairedCount, 2);
});

test('stream: missing 0x62/0x63 frame never cross-pairs voltage and current from different slots', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000], 0);
  stream.ingestSamples('voltage', [960], 0);
  stream.ingestSamples('current', [110000], 10);
  // Missing voltage sample for slot 1; next voltage lands in slot 2.
  stream.ingestSamples('current', [120000], 20);
  stream.ingestSamples('voltage', [980], 20);

  const result = stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(result.ok, true);
  const bucket = result.value.buckets[0];
  assert.equal(bucket.sampleCount, 5);
  assert.equal(bucket.pairedCount, 2, 'only slots with both channels may pair');
  assert.equal(bucket.power.count, 2);
  // Allowed pairs: slot0 9.6V*1.0mA=9.6mW; slot2 9.8V*1.2mA=11.76mW.
  assert.equal(bucket.power.min, 9.6);
  assert.equal(bucket.power.max, 11.76);
  assert.equal(bucket.power.sum, 21.36);
  // Never pair slot0 voltage 9.6 with slot2 current 1.2 (11.52) or 9.8 with 1.0 (9.8).
  const gaps = stream.gaps();
  assert.ok(gaps.some((gap) => gap.kind === 'gap' && gap.channel === 'voltage' && gap.reason === 'missing-samples'));
});

test('stream: gaps and per-reason filter counts are retained and attached to buckets; legal 0V is not deleted', () => {
  const { stream } = makeStream();
  stream.ingestSamples('voltage', [0], 0);
  stream.ingestSamples('current', [-1], 10);
  stream.ingestSamples('voltage', [2001], 20);
  stream.ingestSamples('current', [100000], 100);
  stream.ingestSamples('voltage', [960], 100);
  const stats = stream.stats();
  assert.equal(stats.filtered['negative-value'], 1);
  assert.equal(stats.filtered['out-of-range'], 1);
  assert.equal(stats.rawSize, 3, 'legal 0V voltage + current + voltage only');

  const raw = stream.readRaw({ limit: 100 });
  assert.equal(raw.value.samples[0].channel, 'voltage');
  assert.equal(raw.value.samples[0].raw, 0);
  assert.equal(raw.value.samples[0].value, 0);
  assert.equal(raw.value.samples[0].channel === 'voltage' && raw.value.samples[0].raw === 0, true);

  const result = stream.readBuckets({ fromMs: 0, toMs: 200, bucketMs: 100 });
  assert.equal(result.ok, true);
  const first = result.value.buckets.find((bucket) => bucket.index === 0);
  assert.equal(first.voltage.count, 1);
  assert.equal(first.voltage.min, 0);
  assert.equal(first.filtered['negative-value'], 1);
  assert.equal(first.filtered['out-of-range'], 1);
  assert.ok(first.gaps.some((gap) => gap.kind === 'filter' && gap.reason === 'negative-value'));
  assert.ok(first.gaps.some((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples'));
  assert.deepEqual(result.value.meta.filtered['negative-value'], 1);
});

test('stream: pause, resume, rate change and reconnect produce explicit discontinuities and new epochs', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000], 0);
  const before = stream.stats();
  stream.pause(10);
  stream.resume(20);
  stream.setRate(50, 30);
  stream.markDiscontinuity('disconnect', 40);
  const after = stream.stats();
  assert.equal(after.paused, false);
  assert.equal(after.rateHz, 50);
  assert.ok(after.epoch >= before.epoch + 4);
  const reasons = stream.gaps().filter((gap) => gap.kind === 'discontinuity').map((gap) => gap.reason);
  assert.deepEqual(reasons, ['pause', 'resume', 'rate-change', 'disconnect']);
  assert.equal(stream.setRate(0, 50).ok, false);
  assert.equal(stream.setRate(10001, 50).ok, false);
});

test('stream: width/limit hard caps reject unbounded allocation and structured errors', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000], 0);
  const width = stream.readBuckets({ bucketMs: 60001 });
  assert.equal(width.ok, false);
  assert.equal(width.error.code, 'power/invalid-argument');
  assert.equal(width.error.details.reason, 'bucket-width-out-of-range');
  const widthZero = stream.readBuckets({ bucketMs: 0 });
  assert.equal(widthZero.ok, false);
  const limit = stream.readBuckets({ bucketMs: 1000, limit: 2001 });
  assert.equal(limit.ok, false);
  const tooMany = stream.readBuckets({ fromMs: 0, toMs: 1_000_000, bucketMs: 1 });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.error.details.reason, 'too-many-buckets');
  const rawLimit = stream.readRaw({ limit: 4097 });
  assert.equal(rawLimit.ok, false);
  assert.equal(rawLimit.error.details.reason, 'raw-limit-out-of-range');
  const rawZero = stream.readRaw({ limit: 0 });
  assert.equal(rawZero.ok, false);
  const range = stream.readBuckets({ fromMs: 100, toMs: 50, bucketMs: 10 });
  assert.equal(range.ok, false);
});

test('stream: overflow/NaN samples are rejected by reason without entering the raw ring', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [1.5, Number.NaN, -5, 2_000_000_000], 0);
  const stats = stream.stats();
  assert.equal(stats.rawSize, 0);
  assert.equal(stats.filtered.overflow, 1);
  assert.equal(stats.filtered.nan, 1);
  assert.equal(stats.filtered['negative-value'], 1);
  assert.equal(stats.filtered['out-of-range'], 1);
});

test('event ring: bounded cursor stream and expired cursor structured error', () => {
  let clock = 100;
  const ring = createPowerEventRing({ capacity: 3, now: () => clock++ });
  ring.append('a', { value: 1 });
  ring.append('b', { value: 2 });
  ring.append('c', { value: 3 });
  ring.append('d', { value: 4 });
  const expired = ring.read({ cursor: 0 });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'power/cursor-expired');
  assert.equal(expired.error.details.oldestSeq, 2);
  assert.equal(expired.error.details.newestSeq, 4);
  assert.equal(expired.error.details.capacity, 3);
  const kept = ring.read({ cursor: 1, limit: 2 });
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.value.events.map((event) => event.type), ['b', 'c']);
  assert.equal(kept.value.nextCursor, 3);
  assert.equal(kept.value.dropped, 1);
  const rest = ring.read({ cursor: kept.value.cursor, limit: 10 });
  assert.deepEqual(rest.value.events.map((event) => event.type), ['d']);
  const empty = ring.read({ cursor: rest.value.cursor });
  assert.deepEqual(empty.value.events, []);
  assert.equal(ring.read({ cursor: -1 }).ok, false);
  assert.equal(ring.read({ cursor: 5, limit: 513 }).ok, false);
});

test('stream: cross-bucket filter count is attributed once and gap duration is clipped per bucket', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000], 0);
  stream.ingestSamples('voltage', [960], 0);
  stream.ingestSamples('current', [100000], 100);
  stream.ingestSamples('voltage', [960], 100);
  stream.noteFilter('negative-value', { atMs: 95, count: 3 });
  const result = stream.readBuckets({ fromMs: 0, toMs: 200, bucketMs: 100 });
  assert.equal(result.ok, true);
  const [bucket0, bucket1] = result.value.buckets;
  assert.equal(bucket0.filtered['negative-value'], 3);
  assert.equal(bucket1.filtered['negative-value'] ?? 0, 0);
  const sumBuckets = result.value.buckets
    .reduce((total, bucket) => total + (bucket.filtered['negative-value'] ?? 0), 0);
  assert.equal(sumBuckets, 3, 'bucket sum must equal global filter count');
  assert.equal(result.value.meta.filtered['negative-value'], 3);
  const gap0 = bucket0.gaps.find((gap) => gap.kind === 'filter');
  const gap1 = bucket1.gaps.find((gap) => gap.kind === 'filter');
  assert.equal(gap0.startMs, 95);
  assert.equal(gap0.endMs, 100);
  assert.equal(gap0.durationMs, 5);
  assert.equal(gap0.count, 3);
  assert.equal(gap1.startMs, 100);
  assert.equal(gap1.endMs, 105);
  assert.equal(gap1.durationMs, 5);
  assert.equal('count' in gap1, false);

  const { stream: gapStream } = makeStream();
  gapStream.ingestSamples('current', [100000], 0);
  gapStream.ingestSamples('current', [100000], 120);
  const gapResult = gapStream.readBuckets({ fromMs: 0, toMs: 200, bucketMs: 100 });
  assert.equal(gapResult.ok, true);
  const [g0, g1] = gapResult.value.buckets;
  const missing0 = g0.gaps.find((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
  const missing1 = g1.gaps.find((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
  assert.equal(missing0.startMs, 10);
  assert.equal(missing0.endMs, 100);
  assert.equal(missing0.durationMs, 90);
  assert.equal(missing1.startMs, 100);
  assert.equal(missing1.endMs, 120);
  assert.equal(missing1.durationMs, 20);
});

test('stream: event-only and empty buckets are preserved with exact filter/gap attachment', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000], 0);
  stream.noteFilter('negative-value', { atMs: 350, count: 2 });
  const result = stream.readBuckets({ fromMs: 0, toMs: 600, bucketMs: 100 });
  assert.equal(result.ok, true);
  assert.equal(result.value.buckets.length, 6);
  assert.deepEqual(result.value.buckets.map((bucket) => bucket.index), [0, 1, 2, 3, 4, 5]);
  const eventOnly = result.value.buckets[3];
  assert.equal(eventOnly.sampleCount, 0);
  assert.equal(eventOnly.current, null);
  assert.equal(eventOnly.filtered['negative-value'], 2);
  const eventGap = eventOnly.gaps.find((gap) => gap.kind === 'filter');
  assert.equal(eventGap.startMs, 350);
  assert.equal(eventGap.endMs, 360);
  assert.equal(eventGap.durationMs, 10);
  assert.equal(eventGap.count, 2);
  const empty = result.value.buckets[5];
  assert.equal(empty.sampleCount, 0);
  assert.equal(empty.current, null);
  assert.deepEqual(empty.gaps, []);
  assert.deepEqual(empty.filtered, {});
});

test('stream: bucket sum/avg/power use exact raw integer accumulation without float tails', () => {
  const { stream } = makeStream();
  stream.ingestSamples('voltage', [10, 10, 10], 0);
  stream.ingestSamples('current', [100000, 100000, 100000], 0);
  const result = stream.readBuckets({ fromMs: 0, toMs: 1000, bucketMs: 1000 });
  assert.equal(result.ok, true);
  const bucket = result.value.buckets[0];
  assert.equal(bucket.voltage.sum, 0.3);
  assert.equal(bucket.voltage.avg, 0.1);
  assert.deepEqual(bucket.voltage.raw, { min: 10, max: 10, sum: 30 });
  assert.equal(bucket.power.sum, 0.3);
  assert.equal(bucket.power.avg, 0.1);
  assert.equal(bucket.power.min, 0.1);
  assert.equal(bucket.power.max, 0.1);
  assert.equal(bucket.power.count, 3);
});

test('stream: pause drops unexpected samples until resume; overflowed filter facts are counted', () => {
  const { stream } = makeStream({ maxEvents: 2 });
  stream.noteFilter('dirty-packet');
  stream.noteFilter('dirty-packet');
  stream.noteFilter('dirty-packet');
  assert.equal(stream.stats().filtered['dirty-packet'], 3);
  assert.equal(stream.stats().filteredEventsDropped, 1);

  stream.pause(100);
  const whilePaused = stream.ingestSamples('current', [100000], 110);
  assert.equal(whilePaused.accepted.length, 0);
  assert.equal(stream.stats().rawSize, 0);
  stream.resume(200);
  const afterResume = stream.ingestSamples('current', [100000], 210);
  assert.equal(afterResume.accepted.length, 1);
  assert.equal(stream.stats().rawSize, 1);
});

test('stream: non-EMK v/i profile drives channels, pairing, units, rate range and filter reasons', () => {
  const profile = Object.freeze({
    id: 'v-i-profile',
    displayName: 'V/I bench',
    channels: Object.freeze([
      Object.freeze({ id: 'i', role: 'primary', unit: 'A', scale: 1000, decimals: 3 }),
      Object.freeze({ id: 'v', role: 'secondary', unit: 'V', scale: 1000, decimals: 3 }),
    ]),
    power: Object.freeze({ unit: 'W', from: Object.freeze(['v', 'i']), decimals: 3 }),
    safety: Object.freeze({ rateHz: Object.freeze({ min: 1, max: 50, default: 50 }) }),
    limits: Object.freeze({ maxRawSamples: 64, maxEvents: 64, maxPendingFrames: 64, maxBucketWidthMs: 60000 }),
    filterReasons: Object.freeze(['custom-drop']),
  });
  let nowMs = 0;
  const stream = createPowerAnalyzerStream({
    profile,
    now: () => nowMs,
    sessionStartAt: 0,
    rawCapacity: 64,
    maxEvents: 64,
  });
  assert.equal(stream.rateHz, 50);
  assert.equal(stream.setRate(51).ok, false);
  assert.equal(stream.setRate(25).ok, true);
  stream.ingestSamples('i', [500], 0);
  stream.ingestSamples('v', [2000], 0);
  stream.noteFilter('custom-drop', { atMs: 100, count: 1 });
  const result = stream.readBuckets({ fromMs: 0, toMs: 1000, bucketMs: 1000 });
  assert.equal(result.ok, true);
  const bucket = result.value?.buckets?.[0];
  assert.ok(bucket, JSON.stringify(result));
  assert.equal(result.value.meta.powerPair[0], 'v');
  assert.equal(result.value.meta.powerPair[1], 'i');
  assert.equal(result.value.meta.powerUnit, 'W');
  assert.equal(bucket.i.count, 1);
  assert.equal(bucket.i.min, 0.5);
  assert.equal(bucket.i.unit, 'A');
  assert.equal(bucket.v.count, 1);
  assert.equal(bucket.v.min, 2);
  assert.equal(bucket.v.unit, 'V');
  assert.equal(bucket.voltage, undefined);
  assert.equal(bucket.current, undefined);
  assert.equal(bucket.power.count, 1);
  assert.equal(bucket.power.min, 1);
  assert.equal(bucket.power.max, 1);
  assert.equal(bucket.power.avg, 1);
  assert.equal(bucket.power.sum, 1);
  assert.equal(bucket.power.unit, 'W');
  assert.equal(bucket.pairedCount, 1);
  assert.equal(bucket.first.vRaw, 2000);
  assert.equal(bucket.first.vValue, 2);
  assert.equal(bucket.first.vV, 2);
  assert.equal(bucket.first.iRaw, 500);
  assert.equal(bucket.first.iValue, 0.5);
  assert.equal(bucket.first.iA, 0.5);
  assert.equal(bucket.first.powerW, 1);
  assert.equal(bucket.first.powerUnit, 'W');
  assert.equal(bucket.filtered['custom-drop'], 1);
  assert.equal(result.value.meta.filtered['custom-drop'], 1);

  const noRate = createPowerAnalyzerStream({ profile: { ...profile, safety: {} }, now: () => 0 });
  assert.equal(noRate.setRate(1).ok, false);
  assert.equal(noRate.setRate(1).error.code, 'power/unsupported');
});


test('stream: profile channel ids colliding with reserved bucket fields are rejected', () => {
  for (const id of ['power', 'first', 'last', 'index', 'startMs', 'endMs', 'widthMs', 'sampleCount', 'pairedCount', 'gaps', 'filtered']) {
    assert.throws(
      () => createPowerAnalyzerStream({
        profile: {
          ...EMK850_PROFILE,
          channels: [{ ...EMK850_PROFILE.channels[0], id }],
        },
        now: () => 0,
      }),
      /reserved bucket field/,
      `channel id ${id} must be rejected`,
    );
  }
});

test('stream: filtered middle values leave original-slot holes and never compress pairing', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000, -1, 200000, 300000], 0);
  stream.ingestSamples('voltage', [960, 970, 2001, 980], 0);

  const raw = stream.readRaw({ limit: 100 });
  assert.equal(raw.ok, true);
  const currentRaw = raw.value.samples.filter((sample) => sample.channel === 'current');
  const voltageRaw = raw.value.samples.filter((sample) => sample.channel === 'voltage');
  assert.deepEqual(currentRaw.map((sample) => sample.sourceIndex), [0, 2, 3]);
  assert.deepEqual(currentRaw.map((sample) => sample.slot), [0, 2, 3]);
  assert.deepEqual(currentRaw.map((sample) => sample.tMs), [0, 20, 30]);
  assert.deepEqual(voltageRaw.map((sample) => sample.sourceIndex), [0, 1, 3]);
  assert.deepEqual(voltageRaw.map((sample) => sample.slot), [0, 1, 3]);
  assert.deepEqual(voltageRaw.map((sample) => sample.tMs), [0, 10, 30]);

  const filterEvents = stream.gaps().filter((gap) => gap.kind === 'filter');
  const currentFilter = filterEvents.find((gap) => gap.channel === 'current');
  const voltageFilter = filterEvents.find((gap) => gap.channel === 'voltage');
  assert.equal(currentFilter.reason, 'negative-value');
  assert.equal(currentFilter.atMs, 10);
  assert.equal(currentFilter.startMs, 10);
  assert.equal(currentFilter.endMs, 20);
  assert.equal(voltageFilter.reason, 'out-of-range');
  assert.equal(voltageFilter.atMs, 20);
  assert.equal(voltageFilter.startMs, 20);
  assert.equal(voltageFilter.endMs, 30);

  const result = stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(result.ok, true);
  const bucket = result.value.buckets[0];
  assert.equal(bucket.sampleCount, 6);
  assert.equal(bucket.pairedCount, 2);
  assert.equal(bucket.power.count, 2);
  assert.equal(bucket.power.sum, 39);
  assert.equal(bucket.power.avg, 19.5);
  assert.equal(bucket.power.min, 9.6);
  assert.equal(bucket.power.max, 29.4);
  assert.notEqual(bucket.power.min, 19.4);
  assert.notEqual(bucket.power.avg, 19.4);
  assert.equal(bucket.first.slot, 0);
  assert.equal(bucket.first.alignKey, '0:0');
  assert.equal(bucket.first.currentSourceIndex, 0);
  assert.equal(bucket.first.voltageSourceIndex, 0);
  assert.equal(bucket.last.slot, 3);
  assert.equal(bucket.last.alignKey, '0:3');
  assert.equal(bucket.last.currentSourceIndex, 3);
  assert.equal(bucket.last.voltageSourceIndex, 3);
  assert.equal(stream.stats().filtered['negative-value'], 1);
  assert.equal(stream.stats().filtered['out-of-range'], 1);
});

test('stream: four aligned pairs across 10ms buckets keep canonical times without cross-channel rewrite', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [250000, 250000, 250000, 250000], 0);
  // Voltage arrives 30ms later with the same original four slots; current's
  // canonical last time must not drag voltage onto tMs=30.
  stream.ingestSamples('voltage', [980, 980, 980, 980], 30);

  const raw = stream.readRaw({ limit: 100 });
  assert.equal(raw.ok, true);
  const voltageRaw = raw.value.samples.filter((sample) => sample.channel === 'voltage');
  assert.deepEqual(voltageRaw.map((sample) => sample.slot), [0, 1, 2, 3]);
  assert.deepEqual(voltageRaw.map((sample) => sample.tMs), [0, 10, 20, 30]);
  assert.deepEqual(voltageRaw.map((sample) => sample.sourceIndex), [0, 1, 2, 3]);
  const currentRaw = raw.value.samples.filter((sample) => sample.channel === 'current');
  assert.deepEqual(currentRaw.map((sample) => sample.tMs), [0, 10, 20, 30]);

  const result = stream.readBuckets({ fromMs: 0, toMs: 40, bucketMs: 10 });
  assert.equal(result.ok, true);
  const buckets = result.value.buckets;
  assert.equal(buckets.length, 4);
  assert.deepEqual(buckets.map((bucket) => bucket.index), [0, 1, 2, 3]);
  assert.deepEqual(buckets.map((bucket) => bucket.pairedCount), [1, 1, 1, 1]);
  assert.deepEqual(buckets.map((bucket) => bucket.power.count), [1, 1, 1, 1]);
  assert.deepEqual(buckets.map((bucket) => bucket.power.sum), [24.5, 24.5, 24.5, 24.5]);
  assert.deepEqual(buckets.map((bucket) => bucket.sampleCount), [2, 2, 2, 2]);
  assert.deepEqual(buckets.map((bucket) => bucket.first.slot), [0, 1, 2, 3]);
  assert.deepEqual(buckets.map((bucket) => bucket.first.tMs), [0, 10, 20, 30]);
  assert.equal(buckets.reduce((total, bucket) => total + bucket.pairedCount, 0), 4);
  assert.equal(buckets.reduce((total, bucket) => total + bucket.power.sum, 0), 98);
});

test('stream: first/middle/last filtered entries stay holes and advance the original batch slot span', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [Number.NaN, 100000, 200000, -5], 30);
  stream.ingestSamples('voltage', [980, 2001, 980, 980], 30);
  stream.ingestSamples('current', [300000], 40);
  stream.ingestSamples('voltage', [990], 40);

  const raw = stream.readRaw({ limit: 100 });
  assert.equal(raw.ok, true);
  const currentRaw = raw.value.samples.filter((sample) => sample.channel === 'current');
  const voltageRaw = raw.value.samples.filter((sample) => sample.channel === 'voltage');
  assert.deepEqual(currentRaw.map((sample) => sample.slot), [1, 2, 4]);
  assert.deepEqual(currentRaw.map((sample) => sample.sourceIndex), [1, 2, 0]);
  assert.deepEqual(currentRaw.map((sample) => sample.tMs), [10, 20, 40]);
  assert.deepEqual(voltageRaw.map((sample) => sample.slot), [0, 2, 3, 4]);
  assert.deepEqual(voltageRaw.map((sample) => sample.sourceIndex), [0, 2, 3, 0]);
  assert.deepEqual(voltageRaw.map((sample) => sample.tMs), [0, 20, 30, 40]);

  const events = stream.gaps();
  const filterEvents = events.filter((event) => event.kind === 'filter');
  const currentFilters = filterEvents.filter((event) => event.channel === 'current');
  assert.deepEqual(
    currentFilters.map((event) => [event.reason, event.atMs, event.startMs, event.endMs]),
    [
      ['nan', 0, 0, 10],
      ['negative-value', 30, 30, 40],
    ],
  );
  const voltageFilter = filterEvents.find((event) => event.channel === 'voltage');
  assert.deepEqual(
    [voltageFilter.reason, voltageFilter.atMs, voltageFilter.startMs, voltageFilter.endMs],
    ['out-of-range', 10, 10, 20],
  );

  const missingGaps = events.filter((event) => event.kind === 'gap' && event.reason === 'missing-samples');
  const voltageGap = missingGaps.find((event) => event.channel === 'voltage');
  assert.deepEqual(
    [voltageGap.startMs, voltageGap.endMs, voltageGap.durationMs],
    [10, 20, 10],
  );
  const currentGap = missingGaps.find((event) => event.channel === 'current');
  assert.deepEqual(
    [currentGap.startMs, currentGap.endMs, currentGap.durationMs],
    [30, 40, 10],
  );

  const result = stream.readBuckets({ fromMs: 0, toMs: 50, bucketMs: 10 });
  assert.equal(result.ok, true);
  const paired = result.value.buckets.filter((bucket) => bucket.pairedCount > 0);
  assert.deepEqual(paired.map((bucket) => bucket.index), [2, 4]);
  assert.deepEqual(paired.map((bucket) => bucket.power.sum), [19.6, 29.7]);
  assert.equal(result.value.buckets[0].pairCount === undefined, true);
  assert.equal(result.value.buckets[0].voltageSourceIndex, undefined);
  assert.equal(result.value.buckets[0].first.voltageSourceIndex, 0);
  assert.equal(result.value.buckets[0].first.slot, 0);
  assert.equal(result.value.buckets[1].first.currentSourceIndex, 1);
  assert.equal(result.value.buckets[1].first.slot, 1);
});

test('stream: cross-bucket pairing aligns by canonical epoch slot before display bucketing', () => {
  const { stream } = makeStream();
  // slots 8..11 have canonical times 80,90,100,110 -> two buckets of 100ms.
  stream.ingestSamples('current', [100000, 200000, 300000, 400000], 110);
  stream.ingestSamples('voltage', [980, 980, 980, 980], 110);

  const full = stream.readBuckets({ fromMs: 0, toMs: 200, bucketMs: 100 });
  assert.equal(full.ok, true);
  const [bucket0, bucket1] = full.value.buckets;
  assert.equal(bucket0.sampleCount, 4);
  assert.equal(bucket0.pairedCount, 2);
  assert.equal(bucket0.power.count, 2);
  assert.equal(bucket0.power.sum, 29.4);
  assert.equal(bucket0.first.slot, 8);
  assert.equal(bucket0.first.tMs, 80);
  assert.equal(bucket0.last.slot, 9);
  assert.equal(bucket0.last.tMs, 90);
  assert.equal(bucket1.sampleCount, 4);
  assert.equal(bucket1.pairedCount, 2);
  assert.equal(bucket1.power.count, 2);
  assert.equal(bucket1.power.sum, 68.6);
  assert.equal(bucket1.first.slot, 10);
  assert.equal(bucket1.first.tMs, 100);
  assert.equal(bucket1.last.slot, 11);
  assert.equal(bucket1.last.tMs, 110);
  assert.equal(bucket0.pairedCount + bucket1.pairedCount, 4);
  assert.equal(bucket0.power.sum + bucket1.power.sum, 98);

  const clipped = stream.readBuckets({ fromMs: 100, toMs: 200, bucketMs: 100 });
  assert.equal(clipped.ok, true);
  assert.equal(clipped.value.buckets.length, 1);
  assert.equal(clipped.value.buckets[0].pairedCount, 2);
  assert.equal(clipped.value.buckets[0].power.sum, 68.6);
});

test('stream: bounded late window accepts canonical hole fills and rejects outside window with a gap', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  const first = stream.ingestSamples('current', [100000], 190);
  assert.equal(first.accepted.length, 1);
  assert.equal(first.accepted[0].slot, 19);
  assert.equal(first.accepted[0].tMs, 190);
  stream.ingestSamples('current', [200000], 200);
  stream.ingestSamples('voltage', [980], 200);

  // One slot behind voltage's consumed slot 20: inside window, keeps slot 19.
  const lateInside = stream.ingestSamples('voltage', [960], 190);
  assert.equal(lateInside.accepted.length, 1);
  assert.equal(lateInside.accepted[0].slot, 19);
  assert.equal(lateInside.accepted[0].tMs, 190);
  assert.equal(lateInside.accepted[0].alignKey, '0:19');
  assert.equal(lateInside.rejected.length, 0);

  // Two slots behind (exact boundary) still inside window.
  const boundaryInside = stream.ingestSamples('voltage', [970], 180);
  assert.equal(boundaryInside.accepted.length, 1);
  assert.equal(boundaryInside.accepted[0].slot, 18);
  assert.equal(boundaryInside.accepted[0].tMs, 180);
  assert.equal(boundaryInside.accepted[0].alignKey, '0:18');

  // Three slots behind: outside window, explicit rejection and gap report.
  const lateOutside = stream.ingestSamples('voltage', [990], 170);
  assert.equal(lateOutside.accepted.length, 0);
  assert.equal(lateOutside.rejected.length, 1);
  assert.equal(lateOutside.rejected[0].index, 0);
  assert.equal(lateOutside.rejected[0].reason, 'late-sample');
  assert.equal(lateOutside.rejected[0].slot, 17);
  assert.equal(lateOutside.rejected[0].tMs, 170);
  const lateGap = stream.gaps().find((gap) => gap.kind === 'gap' && gap.reason === 'late-sample');
  assert.ok(lateGap);
  assert.equal(lateGap.channel, 'voltage');
  assert.equal(lateGap.startMs, 170);
  assert.equal(lateGap.endMs, 180);
  assert.equal(lateGap.durationMs, 10);
  assert.equal(lateGap.count, 1);
  assert.equal(stream.stats().filtered['late-sample'], 1);

  // Occupied canonical slot cannot be rewritten by a late duplicate.
  const duplicate = stream.ingestSamples('voltage', [995], 190);
  assert.equal(duplicate.accepted.length, 0);
  assert.equal(duplicate.rejected[0].reason, 'late-sample');
  assert.equal(duplicate.rejected[0].slot, 19);
  assert.equal(stream.stats().filtered['late-sample'], 2);

  const result = stream.readBuckets({ fromMs: 100, toMs: 300, bucketMs: 100 });
  assert.equal(result.ok, true);
  const firstPairBucket = result.value.buckets.find((bucket) => bucket.index === 1);
  assert.equal(firstPairBucket.pairedCount, 1);
  assert.equal(firstPairBucket.power.sum, 9.6);
  assert.equal(firstPairBucket.first.slot, 18);
  assert.equal(firstPairBucket.first.tMs, 180);
  assert.equal(firstPairBucket.last.slot, 19);
  assert.equal(firstPairBucket.last.tMs, 190);
  assert.equal(firstPairBucket.last.powerMw, 9.6);
  const secondPairBucket = result.value.buckets.find((bucket) => bucket.index === 2);
  assert.equal(secondPairBucket.pairedCount, 1);
  assert.equal(secondPairBucket.power.sum, 19.6);
  assert.equal(secondPairBucket.first.slot, 20);
});

test('stream: deterministic random differential matches an independent slot model and canonical gap grid', () => {
  let seed = 331;
  const nextRandom = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  const validCurrent = () => Math.floor(nextRandom() * 500001);
  const validVoltage = () => Math.floor(nextRandom() * 2001);
  const maybeInvalid = (kind) => {
    const roll = nextRandom();
    if (roll < 0.12) return { raw: -1, reason: 'negative-value', valid: false };
    if (roll < 0.2) return { raw: Number.NaN, reason: 'nan', valid: false };
    if (roll < 0.28) {
      return kind === 'current'
        ? { raw: 2_000_000_000, reason: 'out-of-range', valid: false }
        : { raw: 2001, reason: 'out-of-range', valid: false };
    }
    return { raw: kind === 'current' ? validCurrent() : validVoltage(), reason: null, valid: true };
  };

  for (let iteration = 0; iteration < 20; iteration += 1) {
    const { stream } = makeStream({ rawCapacity: 512, maxEvents: 512 });
    const periodMs = 10;
    const scale = { current: 100000, voltage: 100 };
    const expectedSamples = [];
    const expectedSlots = new Map();
    const expectedFiltered = { 'negative-value': 0, nan: 0, 'out-of-range': 0 };
    let slotCursor = 0;
    const rounds = 4 + Math.floor(nextRandom() * 5);
    for (let round = 0; round < rounds; round += 1) {
      const currentLength = 1 + Math.floor(nextRandom() * 4);
      const voltageLength = 1 + Math.floor(nextRandom() * 4);
      const currentAt = (slotCursor + currentLength - 1) * periodMs;
      const voltageAt = (slotCursor + voltageLength - 1) * periodMs;
      for (const [channel, length, at] of [
        ['current', currentLength, currentAt],
        ['voltage', voltageLength, voltageAt],
      ]) {
        const raws = [];
        const entries = [];
        for (let index = 0; index < length; index += 1) {
          const value = maybeInvalid(channel);
          raws.push(value.raw);
          entries.push(value);
        }
        const result = stream.ingestSamples(channel, raws, at);
        assert.deepEqual(
          result.rejected.map((entry) => [entry.index, entry.reason]),
          entries
            .map((entry, index) => (entry.valid ? null : [index, entry.reason]))
            .filter((entry) => entry !== null),
        );
        assert.equal(result.accepted.length, entries.filter((entry) => entry.valid).length);
        for (let index = 0; index < length; index += 1) {
          if (!entries[index].valid) {
            expectedFiltered[entries[index].reason] += 1;
            continue;
          }
          const slot = slotCursor + index;
          const tMs = slot * periodMs;
          expectedSamples.push({ channel, raw: entries[index].raw, slot, tMs, sourceIndex: index });
          let slotRecord = expectedSlots.get(slot);
          if (slotRecord === undefined) {
            slotRecord = {};
            expectedSlots.set(slot, slotRecord);
          }
          slotRecord[channel] = entries[index].raw;
        }
      }
      slotCursor += Math.max(currentLength, voltageLength);
    }

    const raw = stream.readRaw({ limit: 4096 });
    assert.equal(raw.ok, true);
    assert.equal(raw.value.samples.length, expectedSamples.length);
    for (let index = 0; index < expectedSamples.length; index += 1) {
      const actual = raw.value.samples[index];
      const expected = expectedSamples[index];
      assert.equal(actual.channel, expected.channel);
      assert.equal(actual.raw, expected.raw);
      assert.equal(actual.slot, expected.slot);
      assert.equal(actual.tMs, expected.tMs);
      assert.equal(actual.sourceIndex, expected.sourceIndex);
      assert.equal(actual.alignKey, `0:${expected.slot}`);
    }
    assert.deepEqual(stream.stats().filtered['negative-value'], expectedFiltered['negative-value']);
    assert.deepEqual(stream.stats().filtered.nan, expectedFiltered.nan);
    assert.deepEqual(stream.stats().filtered['out-of-range'], expectedFiltered['out-of-range']);

    const width = [10, 20, 50, 100][Math.floor(nextRandom() * 4)];
    const toMs = Math.ceil((slotCursor * periodMs) / width) * width;
    const result = stream.readBuckets({ fromMs: 0, toMs, bucketMs: width });
    assert.equal(result.ok, true);
    const bucketCount = toMs / width;
    assert.equal(result.value.buckets.length, bucketCount);
    for (const bucket of result.value.buckets) {
      const slots = [...expectedSlots.entries()]
        .map(([slot, channels]) => ({ slot, tMs: slot * periodMs, channels }))
        .filter((entry) => entry.tMs >= bucket.startMs && entry.tMs < bucket.endMs);
      let paired = 0;
      let powerSum = 0;
      let powerMin = Infinity;
      let powerMax = -Infinity;
      let sampleCount = 0;
      const stats = {
        current: { count: 0, sumRaw: 0, minRaw: Infinity, maxRaw: -Infinity },
        voltage: { count: 0, sumRaw: 0, minRaw: Infinity, maxRaw: -Infinity },
      };
      for (const slotEntry of slots) {
        for (const channel of ['current', 'voltage']) {
          if (slotEntry.channels[channel] === undefined) continue;
          const rawValue = slotEntry.channels[channel];
          sampleCount += 1;
          const stat = stats[channel];
          stat.count += 1;
          stat.sumRaw += rawValue;
          stat.minRaw = Math.min(stat.minRaw, rawValue);
          stat.maxRaw = Math.max(stat.maxRaw, rawValue);
        }
        if (slotEntry.channels.current !== undefined && slotEntry.channels.voltage !== undefined) {
          const mw = (slotEntry.channels.voltage * slotEntry.channels.current) / (scale.voltage * scale.current);
          paired += 1;
          powerSum += mw;
          powerMin = Math.min(powerMin, mw);
          powerMax = Math.max(powerMax, mw);
        }
      }
      assert.equal(bucket.sampleCount, sampleCount);
      assert.equal(bucket.pairedCount, paired);
      for (const channel of ['current', 'voltage']) {
        const stat = stats[channel];
        if (stat.count === 0) {
          assert.equal(bucket[channel], null);
          continue;
        }
        assert.equal(bucket[channel].count, stat.count);
        assert.equal(bucket[channel].raw.sum, stat.sumRaw);
        assert.equal(bucket[channel].min, stat.minRaw / scale[channel]);
        assert.equal(bucket[channel].max, stat.maxRaw / scale[channel]);
        assert.ok(Math.abs(bucket[channel].avg - stat.sumRaw / (scale[channel] * stat.count)) < 1e-9);
        assert.ok(Math.abs(bucket[channel].sum - stat.sumRaw / scale[channel]) < 1e-9);
      }
      if (paired === 0) {
        assert.equal(bucket.power, null);
      } else {
        assert.equal(bucket.power.count, paired);
        assert.ok(Math.abs(bucket.power.sum - powerSum) < 1e-9);
        assert.ok(Math.abs(bucket.power.avg - powerSum / paired) < 1e-9);
        assert.ok(Math.abs(bucket.power.min - powerMin) < 1e-9);
        assert.ok(Math.abs(bucket.power.max - powerMax) < 1e-9);
      }
    }

    // Every gap/filter event time sits on the canonical slot-period grid.
    for (const event of stream.gaps()) {
      assert.equal(event.startMs % periodMs, 0);
      assert.equal(event.endMs % periodMs, 0);
      assert.ok(event.endMs >= event.startMs);
      assert.equal(event.durationMs, event.endMs - event.startMs);
      if (event.kind === 'filter') {
        assert.equal(event.endMs - event.startMs, periodMs);
      }
    }
  }
});

test('stream: late-window hole fill retracts missing-samples gap and restores pairing', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  stream.ingestSamples('current', [100000, 200000, 300000], 20);
  stream.ingestSamples('voltage', [960], 0);
  stream.ingestSamples('voltage', [980], 20);

  const before = stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(before.ok, true);
  const beforeBucket = before.value.buckets[0];
  assert.equal(beforeBucket.sampleCount, 5);
  assert.equal(beforeBucket.pairedCount, 2);
  assert.equal(beforeBucket.power.count, 2);
  assert.equal(beforeBucket.power.sum, 39);
  const beforeMissing = beforeBucket.gaps.filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
  assert.equal(beforeMissing.length, 1);
  assert.equal(beforeMissing[0].channel, 'voltage');
  assert.equal(beforeMissing[0].startMs, 10);
  assert.equal(beforeMissing[0].endMs, 20);
  assert.equal(beforeMissing[0].durationMs, 10);

  const late = stream.ingestSamples('voltage', [970], 10);
  assert.equal(late.accepted.length, 1);
  assert.equal(late.accepted[0].slot, 1);
  assert.equal(late.accepted[0].tMs, 10);
  assert.equal(late.accepted[0].alignKey, '0:1');
  assert.equal(late.rejected.length, 0);
  assert.equal(
    stream.gaps().filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples' && gap.channel === 'voltage').length,
    0,
  );

  const after = stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(after.ok, true);
  const afterBucket = after.value.buckets[0];
  assert.equal(afterBucket.sampleCount, 6);
  assert.equal(afterBucket.pairedCount, 3);
  assert.equal(afterBucket.power.count, 3);
  assert.equal(afterBucket.power.sum, 58.4);
  assert.equal(afterBucket.voltage.count, 3);
  assert.equal(afterBucket.gaps.some((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples'), false);
  assert.deepEqual(afterBucket.gaps.filter((gap) => gap.kind === 'gap'), []);
});

test('stream: late fills split and retract multi-slot missing gaps per final accepted slots', () => {
  const { stream } = makeStream({ lateWindowSlots: 3 });
  stream.ingestSamples('voltage', [960], 0);
  stream.ingestSamples('voltage', [980], 40);
  const missing = () => stream.gaps()
    .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples' && gap.channel === 'voltage')
    .map((gap) => [gap.startMs, gap.endMs, gap.durationMs]);
  assert.deepEqual(missing(), [[10, 40, 30]]);

  const middle = stream.ingestSamples('voltage', [970], 20);
  assert.equal(middle.accepted.length, 1);
  assert.equal(middle.accepted[0].slot, 2);
  assert.deepEqual(missing(), [[10, 20, 10], [30, 40, 10]]);

  const left = stream.ingestSamples('voltage', [965], 10);
  assert.equal(left.accepted.length, 1);
  assert.equal(left.accepted[0].slot, 1);
  assert.deepEqual(missing(), [[30, 40, 10]]);

  const right = stream.ingestSamples('voltage', [975], 30);
  assert.equal(right.accepted.length, 1);
  assert.equal(right.accepted[0].slot, 3);
  assert.deepEqual(missing(), []);
});

test('stream: non-backdated same-time duplicate batch is rejected without forward slot shift', () => {
  const { stream } = makeStream();
  const first = stream.ingestSamples('current', [100000, 200000], 10);
  assert.deepEqual(first.accepted.map((sample) => sample.slot), [0, 1]);

  const duplicate = stream.ingestSamples('current', [100000, 200000], 10);
  assert.equal(duplicate.accepted.length, 0);
  assert.deepEqual(
    duplicate.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[0, 'late-sample', 0, 0], [1, 'late-sample', 1, 10]],
  );
  assert.equal(stream.stats().rawSize, 2);
  assert.equal(stream.stats().filtered['late-sample'], 2);
  assert.deepEqual(stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot), [0, 1]);

  const buckets = stream.readBuckets({ fromMs: 0, toMs: 50, bucketMs: 10 });
  assert.equal(buckets.ok, true);
  const occupied = buckets.value.buckets.filter((bucket) => bucket.sampleCount > 0);
  assert.deepEqual(occupied.map((bucket) => bucket.index), [0, 1]);
  assert.deepEqual(occupied.map((bucket) => bucket.current.count), [1, 1]);

  const next = stream.ingestSamples('current', [300000], 20);
  assert.equal(next.accepted.length, 1);
  assert.equal(next.accepted[0].slot, 2);
  assert.deepEqual(stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot), [0, 1, 2]);
});

test('stream: non-backdated overlapping batch rejects occupied prefix and continues only new tail slots', () => {
  const { stream } = makeStream();
  const first = stream.ingestSamples('current', [100000, 200000], 10);
  assert.deepEqual(first.accepted.map((sample) => sample.slot), [0, 1]);

  // Repeated tail sample 200000 stays on slot 1 and is rejected; only the new
  // sample 300000 continues at slot 2.
  const overlap = stream.ingestSamples('current', [200000, 300000], 20);
  assert.deepEqual(overlap.accepted.map((sample) => [sample.slot, sample.tMs, sample.raw]), [[2, 20, 300000]]);
  assert.equal(overlap.accepted[0].sourceIndex, 1);
  assert.deepEqual(
    overlap.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[0, 'late-sample', 1, 10]],
  );

  const repeat = stream.ingestSamples('current', [200000, 300000], 20);
  assert.equal(repeat.accepted.length, 0);
  assert.deepEqual(repeat.rejected.map((entry) => [entry.index, entry.slot]), [[0, 1], [1, 2]]);
  assert.equal(repeat.rejected.every((entry) => entry.reason === 'late-sample'), true);
  assert.deepEqual(stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot), [0, 1, 2]);

  const next = stream.ingestSamples('current', [400000], 30);
  assert.equal(next.accepted.length, 1);
  assert.equal(next.accepted[0].slot, 3);
});

test('stream: non-backdated fresh frame at same frozen clock continues at next free slot', () => {
  const { stream } = makeStream();
  stream.ingestSamples('voltage', [960, 970], 0);
  const fresh = stream.ingestSamples('voltage', [0], 0);
  assert.equal(fresh.rejected.length, 0);
  assert.equal(fresh.accepted.length, 1);
  assert.equal(fresh.accepted[0].slot, 2);
  assert.equal(fresh.accepted[0].tMs, 20);
  assert.equal(fresh.accepted[0].raw, 0);
  assert.deepEqual(stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot), [0, 1, 2]);
});

test('stream: non-whole bucket range rounds outward and toMs boundary is exclusive at bucket edge', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', Array(10).fill(100000), 90);
  stream.ingestSamples('current', Array(10).fill(200000), 190);
  stream.ingestSamples('current', Array(10).fill(300000), 290);

  const nonWhole = stream.readBuckets({ fromMs: 120, toMs: 280, bucketMs: 100 });
  assert.equal(nonWhole.ok, true);
  assert.equal(nonWhole.value.meta.fromMs, 100);
  assert.equal(nonWhole.value.meta.toMs, 300);
  assert.deepEqual(nonWhole.value.buckets.map((bucket) => bucket.index), [1, 2]);
  assert.deepEqual(nonWhole.value.buckets.map((bucket) => bucket.current.count), [10, 10]);
  assert.equal(nonWhole.value.buckets[0].current.min, 2);
  assert.equal(nonWhole.value.buckets[1].current.max, 3);
  assert.equal(nonWhole.value.buckets[0].first.tMs, 100);

  const toExact = stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(toExact.ok, true);
  assert.deepEqual(toExact.value.buckets.map((bucket) => bucket.index), [0]);
  assert.equal(toExact.value.buckets[0].current.count, 10);
  assert.equal(toExact.value.buckets[0].last.tMs, 90);

  const toPartial = stream.readBuckets({ fromMs: 0, toMs: 105, bucketMs: 100 });
  assert.equal(toPartial.ok, true);
  assert.deepEqual(toPartial.value.buckets.map((bucket) => bucket.index), [0, 1]);
  assert.deepEqual(toPartial.value.buckets.map((bucket) => bucket.current.count), [10, 10]);

  const fromExact = stream.readBuckets({ fromMs: 100, toMs: 200, bucketMs: 100 });
  assert.equal(fromExact.ok, true);
  assert.deepEqual(fromExact.value.buckets.map((bucket) => bucket.index), [1]);
  assert.equal(fromExact.value.buckets[0].first.tMs, 100);

  const rawEdge = stream.readRaw({ fromMs: 100, toMs: 200, limit: 100 });
  assert.equal(rawEdge.ok, true);
  assert.equal(rawEdge.value.samples.length, 10);
  assert.equal(rawEdge.value.samples[0].tMs, 100);
  assert.equal(rawEdge.value.samples[9].tMs, 190);
});

test('stream: multi-element late batch window uses nominal end slot and rejects whole batch outside', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  stream.ingestSamples('voltage', [960], 200);

  const inside = stream.ingestSamples('voltage', [961, 962, 963], 180);
  assert.equal(inside.rejected.length, 0);
  assert.deepEqual(
    inside.accepted.map((sample) => [sample.slot, sample.tMs, sample.sourceIndex]),
    [[16, 160, 0], [17, 170, 1], [18, 180, 2]],
  );

  const outside = stream.ingestSamples('voltage', [964, 965, 966], 170);
  assert.equal(outside.accepted.length, 0);
  assert.deepEqual(
    outside.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[0, 'late-sample', 15, 150], [1, 'late-sample', 16, 160], [2, 'late-sample', 17, 170]],
  );
  const lateGaps = stream.gaps().filter((gap) => gap.kind === 'gap' && gap.reason === 'late-sample');
  assert.equal(lateGaps.length, 1);
  const lateGap = lateGaps[0];
  assert.equal(lateGap.channel, 'voltage');
  assert.equal(lateGap.startMs, 150);
  assert.equal(lateGap.endMs, 180);
  assert.equal(lateGap.durationMs, 30);
  assert.equal(lateGap.count, 3);
  assert.equal(lateGap.lateBySlots, 3);
  assert.equal(lateGap.lateWindowSlots, 2);
  assert.equal(stream.stats().filtered['late-sample'], 3);

  const missing = stream.gaps()
    .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples' && gap.channel === 'voltage')
    .map((gap) => [gap.startMs, gap.endMs]);
  assert.deepEqual(missing, [[190, 200]]);
});

test('stream: default bucket range reflects late-inserted canonical minimum', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  stream.ingestSamples('current', [100000], 190);
  stream.ingestSamples('current', [200000], 200);
  stream.ingestSamples('voltage', [980], 200);
  const late = stream.ingestSamples('voltage', [960], 180);
  assert.equal(late.accepted.length, 1);
  assert.equal(late.accepted[0].slot, 18);
  assert.equal(late.accepted[0].tMs, 180);

  const result = stream.readBuckets({ bucketMs: 10 });
  assert.equal(result.ok, true);
  assert.equal(result.value.meta.fromMs, 180);
  assert.equal(result.value.meta.toMs, 210);
  assert.deepEqual(result.value.buckets.map((bucket) => bucket.index), [18, 19, 20]);
  assert.equal(result.value.buckets[0].voltage.count, 1);
  assert.equal(result.value.buckets[0].voltage.min, 9.6);
  assert.equal(result.value.buckets[0].pairedCount, 0);
  assert.equal(result.value.buckets[1].current.count, 1);
  assert.equal(result.value.buckets[1].pairedCount, 0);
  const missing = result.value.buckets[1].gaps
    .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
  assert.equal(missing.length, 1);
  assert.equal(missing[0].channel, 'voltage');
  assert.equal(missing[0].startMs, 190);
  assert.equal(missing[0].endMs, 200);
  assert.equal(missing[0].durationMs, 10);
  assert.equal(result.value.buckets[2].pairedCount, 1);
  assert.equal(result.value.buckets[2].power.sum, 19.6);
  assert.equal(stream.stats().lastTMs, 200);
});

test('stream: epoch switch reuses slot numbers without cross-epoch pairing or gap collision', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  stream.ingestSamples('current', [100000], 0);
  stream.ingestSamples('voltage', [960], 0);
  stream.ingestSamples('voltage', [980], 20);
  stream.markDiscontinuity('disconnect', 30);
  stream.ingestSamples('current', [300000], 30);
  stream.ingestSamples('voltage', [990], 30);
  stream.ingestSamples('voltage', [1000], 50);

  const raw = stream.readRaw({ limit: 100 });
  assert.equal(raw.ok, true);
  assert.deepEqual(
    raw.value.samples.map((sample) => [sample.epoch, sample.slot, sample.alignKey]),
    [[0, 0, '0:0'], [0, 0, '0:0'], [0, 2, '0:2'], [1, 0, '1:0'], [1, 0, '1:0'], [1, 2, '1:2']],
  );
  const missing = stream.gaps()
    .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples' && gap.channel === 'voltage')
    .map((gap) => [gap.startMs, gap.endMs]);
  assert.deepEqual(missing, [[10, 20], [40, 50]]);

  const result = stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(result.ok, true);
  const bucket = result.value.buckets[0];
  assert.equal(bucket.sampleCount, 6);
  assert.equal(bucket.current.count, 2);
  assert.equal(bucket.voltage.count, 4);
  assert.equal(bucket.pairedCount, 2);
  assert.equal(bucket.power.count, 2);
  assert.equal(bucket.power.sum, 39.3);
  const bucketMissing = bucket.gaps
    .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples')
    .map((gap) => [gap.channel, gap.startMs, gap.endMs]);
  assert.deepEqual(bucketMissing, [['voltage', 10, 20], ['voltage', 40, 50]]);
});

test('stream: deterministic random differential maintains missing-samples gap model across fills and duplicates', () => {
  let seed = 339;
  const nextRandom = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  const validCurrent = () => Math.floor(nextRandom() * 500001);
  const validVoltage = () => Math.floor(nextRandom() * 2001);
  const maybeInvalid = (kind) => {
    const roll = nextRandom();
    if (roll < 0.12) return { raw: -1, reason: 'negative-value', valid: false };
    if (roll < 0.2) return { raw: Number.NaN, reason: 'nan', valid: false };
    if (roll < 0.28) {
      return kind === 'current'
        ? { raw: 2_000_000_000, reason: 'out-of-range', valid: false }
        : { raw: 2001, reason: 'out-of-range', valid: false };
    }
    return { raw: kind === 'current' ? validCurrent() : validVoltage(), reason: null, valid: true };
  };
  const periodMs = 10;
  const scale = { current: 100000, voltage: 100 };

  for (let iteration = 0; iteration < 20; iteration += 1) {
    const { stream } = makeStream({ rawCapacity: 512, maxEvents: 512, lateWindowSlots: 4 });
    const expectedRaw = [];
    const slotValues = { current: new Map(), voltage: new Map() };
    const expectedFiltered = { 'negative-value': 0, nan: 0, 'out-of-range': 0, 'late-sample': 0 };
    let slotCursor = 0;
    const rounds = 4 + Math.floor(nextRandom() * 5);
    for (let round = 0; round < rounds; round += 1) {
      const currentLength = 1 + Math.floor(nextRandom() * 4);
      const voltageLength = 1 + Math.floor(nextRandom() * 4);
      const currentAt = (slotCursor + currentLength - 1) * periodMs;
      const voltageAt = (slotCursor + voltageLength - 1) * periodMs;
      for (const [channel, length, at] of [
        ['current', currentLength, currentAt],
        ['voltage', voltageLength, voltageAt],
      ]) {
        const raws = [];
        const entries = [];
        for (let index = 0; index < length; index += 1) {
          const value = maybeInvalid(channel);
          raws.push(value.raw);
          entries.push(value);
        }
        const result = stream.ingestSamples(channel, raws, at);
        assert.deepEqual(
          result.rejected.map((entry) => [entry.index, entry.reason]),
          entries
            .map((entry, index) => (entry.valid ? null : [index, entry.reason]))
            .filter((entry) => entry !== null),
        );
        assert.equal(result.accepted.length, entries.filter((entry) => entry.valid).length);
        const holes = [];
        for (let index = 0; index < length; index += 1) {
          const slot = slotCursor + index;
          const tMs = slot * periodMs;
          if (!entries[index].valid) {
            expectedFiltered[entries[index].reason] += 1;
            if (index < length - 1) holes.push({ slot, tMs });
            continue;
          }
          expectedRaw.push({ channel, raw: entries[index].raw, slot, tMs, sourceIndex: index });
          slotValues[channel].set(slot, entries[index].raw);
        }
        if (holes.length > 0 && nextRandom() < 0.75) {
          const hole = holes[Math.floor(nextRandom() * holes.length)];
          const rawValue = channel === 'current' ? validCurrent() : validVoltage();
          const late = stream.ingestSamples(channel, [rawValue], hole.tMs);
          assert.equal(late.rejected.length, 0);
          assert.equal(late.accepted.length, 1);
          assert.equal(late.accepted[0].slot, hole.slot);
          assert.equal(late.accepted[0].tMs, hole.tMs);
          expectedRaw.push({ channel, raw: rawValue, slot: hole.slot, tMs: hole.tMs, sourceIndex: 0 });
          slotValues[channel].set(hole.slot, rawValue);
        }
        const hasDistinctValues = new Set(raws).size > 1;
        if (entries.every((entry) => entry.valid) && hasDistinctValues && nextRandom() < 0.5) {
          const duplicate = stream.ingestSamples(channel, raws, at);
          assert.equal(duplicate.accepted.length, 0);
          assert.equal(duplicate.rejected.length, length);
          assert.deepEqual(
            duplicate.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
            entries.map((entry, index) => [index, 'late-sample', slotCursor + index, (slotCursor + index) * periodMs]),
          );
          expectedFiltered['late-sample'] += length;
        }
      }
      slotCursor += Math.max(currentLength, voltageLength);
    }

    const raw = stream.readRaw({ limit: 4096 });
    assert.equal(raw.ok, true);
    assert.equal(raw.value.samples.length, expectedRaw.length);
    for (let index = 0; index < expectedRaw.length; index += 1) {
      const actual = raw.value.samples[index];
      const expected = expectedRaw[index];
      assert.equal(actual.channel, expected.channel);
      assert.equal(actual.raw, expected.raw);
      assert.equal(actual.slot, expected.slot);
      assert.equal(actual.tMs, expected.tMs);
      assert.equal(actual.sourceIndex, expected.sourceIndex);
      assert.equal(actual.alignKey, `0:${expected.slot}`);
    }
    const filtered = stream.stats().filtered;
    assert.equal(filtered['negative-value'], expectedFiltered['negative-value']);
    assert.equal(filtered.nan, expectedFiltered.nan);
    assert.equal(filtered['out-of-range'], expectedFiltered['out-of-range']);
    assert.equal(filtered['late-sample'], expectedFiltered['late-sample']);

    const expectedGaps = { current: [], voltage: [] };
    for (const channel of ['current', 'voltage']) {
      const slots = [...slotValues[channel].keys()].sort((left, right) => left - right);
      for (let index = 0; index < slots.length - 1; index += 1) {
        if (slots[index + 1] > slots[index] + 1) {
          expectedGaps[channel].push({
            channel,
            startMs: (slots[index] + 1) * periodMs,
            endMs: slots[index + 1] * periodMs,
          });
        }
      }
    }
    const actualMissing = stream.gaps().filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
    for (const channel of ['current', 'voltage']) {
      const actual = actualMissing
        .filter((gap) => gap.channel === channel)
        .map((gap) => [gap.startMs, gap.endMs])
        .sort((left, right) => (left[0] - right[0]) || (left[1] - right[1]));
      const expected = expectedGaps[channel]
        .map((gap) => [gap.startMs, gap.endMs])
        .sort((left, right) => (left[0] - right[0]) || (left[1] - right[1]));
      assert.deepEqual(actual, expected);
      for (const gap of actualMissing.filter((item) => item.channel === channel)) {
        for (const slot of slotValues[channel].keys()) {
          const tMs = slot * periodMs;
          assert.equal(tMs >= gap.startMs && tMs < gap.endMs, false, `gap [${gap.startMs},${gap.endMs}) covers accepted slot ${slot}`);
        }
      }
    }

    const width = [10, 20, 50, 100][Math.floor(nextRandom() * 4)];
    const toMs = Math.ceil((slotCursor * periodMs) / width) * width;
    const result = stream.readBuckets({ fromMs: 0, toMs, bucketMs: width });
    assert.equal(result.ok, true);
    const expectedBucketGaps = new Map();
    for (const channel of ['current', 'voltage']) {
      for (const gap of expectedGaps[channel]) {
        const firstIndex = Math.floor(gap.startMs / width);
        const lastIndex = Math.floor((gap.endMs - 1e-9) / width);
        for (let bucketIndex = firstIndex; bucketIndex <= lastIndex; bucketIndex += 1) {
          const startMs = Math.max(gap.startMs, bucketIndex * width);
          const endMs = Math.min(gap.endMs, (bucketIndex + 1) * width);
          if (endMs <= startMs) continue;
          let list = expectedBucketGaps.get(bucketIndex);
          if (list === undefined) {
            list = [];
            expectedBucketGaps.set(bucketIndex, list);
          }
          list.push([channel, startMs, endMs, endMs - startMs]);
        }
      }
    }
    for (const bucket of result.value.buckets) {
      const actual = bucket.gaps
        .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples')
        .map((gap) => [gap.channel, gap.startMs, gap.endMs, gap.durationMs])
        .sort((left, right) => (left[0].localeCompare(right[0])) || (left[1] - right[1]));
      const expected = (expectedBucketGaps.get(bucket.index) ?? [])
        .slice()
        .sort((left, right) => (left[0].localeCompare(right[0])) || (left[1] - right[1]));
      assert.deepEqual(actual, expected);

      let sampleCount = 0;
      let paired = 0;
      let powerSum = 0;
      const slotTimes = new Set();
      for (const channel of ['current', 'voltage']) {
        for (const [slot, rawValue] of slotValues[channel]) {
          const tMs = slot * periodMs;
          if (tMs < bucket.startMs || tMs >= bucket.endMs) continue;
          sampleCount += 1;
          if (channel === 'current') slotTimes.add(slot);
        }
      }
      for (const slot of slotTimes) {
        const current = slotValues.current.get(slot);
        const voltage = slotValues.voltage.get(slot);
        if (current === undefined || voltage === undefined) continue;
        const tMs = slot * periodMs;
        if (tMs < bucket.startMs || tMs >= bucket.endMs) continue;
        paired += 1;
        powerSum += (voltage * current) / (scale.voltage * scale.current);
      }
      assert.equal(bucket.sampleCount, sampleCount);
      assert.equal(bucket.pairedCount, paired);
      if (paired === 0) {
        assert.equal(bucket.power, null);
      } else {
        assert.equal(bucket.power.count, paired);
        assert.ok(Math.abs(bucket.power.sum - powerSum) < 1e-9);
      }
    }
  }
});

test('session: same-chunk consecutive frames at frozen clock keep all samples, slots, pairing and power', async () => {
  const { session, transport } = makePowerSession();
  const opened = await session.initialize();
  assert.equal(opened.ok, true);
  // Mirror the review reproduction: current [100000,200000] + [300000,400000]
  // and voltage [960,970] + [970,980] arrive in one chunk at the same
  // monotonic timestamp. Base keeps all four samples per channel and pairs
  // four slots; the second voltage 970 is a legal boundary sample, not a
  // duplicate.
  transport.emitData(concatBytes(
    currentFrame([100000, 200000]),
    currentFrame([300000, 400000]),
    voltageFrame([960, 970]),
    voltageFrame([970, 980]),
  ));
  const raw = session.readRaw({ limit: 100 });
  assert.equal(raw.ok, true);
  assert.equal(raw.value.samples.length, 8);
  const currentSamples = raw.value.samples.filter((sample) => sample.channel === 'current');
  const voltageSamples = raw.value.samples.filter((sample) => sample.channel === 'voltage');
  assert.deepEqual(
    currentSamples.map((sample) => [sample.slot, sample.tMs, sample.raw, sample.sourceIndex, sample.batchLength]),
    [[0, 0, 100000, 0, 2], [1, 10, 200000, 1, 2], [2, 20, 300000, 0, 2], [3, 30, 400000, 1, 2]],
  );
  assert.deepEqual(
    voltageSamples.map((sample) => [sample.slot, sample.tMs, sample.raw, sample.sourceIndex, sample.batchLength]),
    [[0, 0, 960, 0, 2], [1, 10, 970, 1, 2], [2, 20, 970, 0, 2], [3, 30, 980, 1, 2]],
  );
  const buckets = session.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(buckets.ok, true);
  const bucket = buckets.value.buckets[0];
  assert.equal(bucket.sampleCount, 8);
  assert.equal(bucket.current.count, 4);
  assert.equal(bucket.voltage.count, 4);
  assert.equal(bucket.pairedCount, 4);
  assert.equal(bucket.power.count, 4);
  assert.equal(bucket.power.sum, 97.3);
  assert.equal(
    bucket.gaps.some((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples'),
    false,
  );
  assert.equal(session.stream.stats().filtered['late-sample'], 0);
  await session.close();
});

test('session: same-chunk constant single-sample and 14-sample frames are accepted as legal consecutive frames', async () => {
  const single = makePowerSession();
  assert.equal((await single.session.initialize()).ok, true);
  single.transport.emitData(concatBytes(
    currentFrame([100000]),
    currentFrame([100000]),
    voltageFrame([960]),
    voltageFrame([960]),
  ));
  const singleRaw = single.session.readRaw({ limit: 100 });
  assert.equal(singleRaw.ok, true);
  assert.equal(singleRaw.value.samples.length, 4);
  assert.deepEqual(
    singleRaw.value.samples.filter((sample) => sample.channel === 'current')
      .map((sample) => [sample.slot, sample.tMs, sample.raw, sample.batchLength]),
    [[0, 0, 100000, 1], [1, 10, 100000, 1]],
  );
  assert.deepEqual(
    singleRaw.value.samples.filter((sample) => sample.channel === 'voltage')
      .map((sample) => [sample.slot, sample.tMs, sample.raw, sample.batchLength]),
    [[0, 0, 960, 1], [1, 10, 960, 1]],
  );
  const singleBuckets = single.session.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 });
  assert.equal(singleBuckets.ok, true);
  assert.equal(singleBuckets.value.buckets[0].sampleCount, 4);
  assert.equal(singleBuckets.value.buckets[0].pairedCount, 2);
  assert.equal(singleBuckets.value.buckets[0].power.sum, 19.2);
  await single.session.close();

  const batch = makePowerSession();
  assert.equal((await batch.session.initialize()).ok, true);
  const current14 = Array(14).fill(100000);
  const voltage14 = Array(14).fill(960);
  batch.transport.emitData(concatBytes(
    currentFrame(current14),
    currentFrame(current14),
    voltageFrame(voltage14),
    voltageFrame(voltage14),
  ));
  const batchRaw = batch.session.readRaw({ limit: 200 });
  assert.equal(batchRaw.ok, true);
  assert.equal(batchRaw.value.samples.length, 56);
  const currentBatch = batchRaw.value.samples.filter((sample) => sample.channel === 'current');
  assert.equal(currentBatch.length, 28);
  assert.deepEqual(currentBatch.map((sample) => sample.slot), Array.from({ length: 28 }, (_, index) => index));
  assert.equal(currentBatch.every((sample) => sample.batchLength === 14), true);
  assert.equal(currentBatch.some((sample) => sample.raw !== 100000), false);
  const batchBuckets = batch.session.readBuckets({ fromMs: 0, toMs: 300, bucketMs: 300 });
  assert.equal(batchBuckets.ok, true);
  assert.equal(batchBuckets.value.buckets[0].sampleCount, 56);
  assert.equal(batchBuckets.value.buckets[0].pairedCount, 28);
  assert.equal(batchBuckets.value.buckets[0].power.count, 28);
  assert.equal(batchBuckets.value.buckets[0].power.sum, 268.8);
  await batch.session.close();
});

test('stream: non-integer rate late fills keep canonical slot gaps without duplicates or float fragments', () => {
  const { stream } = makeStream({ lateWindowSlots: 20 });
  assert.equal(stream.setRate(300, 0).ok, true);
  const period = 1000 / 300;
  const missing = () => stream.gaps()
    .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples' && gap.channel === 'current')
    .map((gap) => [gap.startMs, gap.endMs, gap.durationMs]);

  assert.equal(stream.ingestSamples('current', [100000], 0.1).accepted[0].slot, 0);
  assert.equal(stream.ingestSamples('current', [200000], 30.1).accepted[0].slot, 9);
  const fill = stream.ingestSamples('current', [300000, 400000, 500000], 23.4);
  assert.deepEqual(fill.accepted.map((sample) => sample.slot), [5, 6, 7]);
  assert.deepEqual(missing(), [
    [1 * period, 5 * period, 5 * period - 1 * period],
    [8 * period, 9 * period, 9 * period - 8 * period],
  ]);
  for (const gap of stream.gaps().filter((entry) => entry.reason === 'missing-samples')) {
    assert.ok(gap.durationMs > 1e-9, `gap must not be a float fragment: ${gap.startMs}..${gap.endMs}`);
  }

  for (const slot of [1, 2, 3, 4, 8]) {
    const late = stream.ingestSamples('current', [100000 + slot], slot * period + 0.05);
    assert.equal(late.accepted.length, 1);
    assert.equal(late.accepted[0].slot, slot);
  }
  assert.deepEqual(missing(), []);
  const raw = stream.readRaw({ limit: 100 });
  assert.equal(raw.ok, true);
  assert.deepEqual(raw.value.samples.map((sample) => sample.slot).sort((left, right) => left - right),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const buckets = stream.readBuckets({ fromMs: 0, toMs: 40, bucketMs: 100 });
  assert.equal(buckets.ok, true);
  assert.equal(buckets.value.buckets[0].current.count, 10);
  assert.equal(buckets.value.buckets[0].sampleCount, 10);
  assert.equal(
    buckets.value.buckets[0].gaps.some((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples'),
    false,
  );
});

test('stream: fractional epoch base gap split leaves one canonical right segment', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  const base = 1 / 3;
  stream.markDiscontinuity('pause', base);
  const first = stream.ingestSamples('voltage', [960], base);
  assert.equal(first.accepted.length, 1);
  assert.equal(first.accepted[0].slot, 0);
  assert.equal(first.accepted[0].tMs, base);
  const last = stream.ingestSamples('voltage', [980], base + 30);
  assert.equal(last.accepted.length, 1);
  assert.equal(last.accepted[0].slot, 3);
  assert.equal(last.accepted[0].tMs, base + 30);
  const missing = () => stream.gaps()
    .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples' && gap.channel === 'voltage')
    .map((gap) => [gap.startMs, gap.endMs, gap.durationMs]);
  assert.deepEqual(missing(), [[base + 10, base + 30, 20]]);

  const middle = stream.ingestSamples('voltage', [970], base + 10);
  assert.equal(middle.accepted.length, 1);
  assert.equal(middle.accepted[0].slot, 1);
  assert.deepEqual(missing(), [[base + 20, base + 30, 10]]);

  const right = stream.ingestSamples('voltage', [975], base + 20);
  assert.equal(right.accepted.length, 1);
  assert.equal(right.accepted[0].slot, 2);
  assert.deepEqual(missing(), []);
});

test('stream: same-clock shorter and prefix replay stay on original slots and old batch replay is rejected', () => {
  const { stream } = makeStream();
  const first = stream.ingestSamples('current', [100000, 200000, 300000], 20);
  assert.deepEqual(first.accepted.map((sample) => sample.slot), [0, 1, 2]);

  const shorter = stream.ingestSamples('current', [100000, 200000], 20);
  assert.equal(shorter.accepted.length, 0);
  assert.deepEqual(
    shorter.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[0, 'late-sample', 0, 0], [1, 'late-sample', 1, 10]],
  );
  const prefix = stream.ingestSamples('current', [100000], 20);
  assert.equal(prefix.accepted.length, 0);
  assert.deepEqual(
    prefix.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[0, 'late-sample', 0, 0]],
  );
  assert.equal(stream.stats().rawSize, 3);
  assert.deepEqual(stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot), [0, 1, 2]);

  const { stream: oldStream } = makeStream();
  oldStream.ingestSamples('current', [100000, 200000], 10);
  oldStream.ingestSamples('current', [300000, 400000], 20);
  const replay = oldStream.ingestSamples('current', [100000, 200000], 20);
  assert.equal(replay.accepted.length, 0);
  assert.deepEqual(
    replay.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[0, 'late-sample', 0, 0], [1, 'late-sample', 1, 10]],
  );
  assert.equal(oldStream.stats().rawSize, 4);
  const next = oldStream.ingestSamples('current', [500000], 30);
  assert.equal(next.accepted.length, 1);
  assert.equal(next.accepted[0].slot, 4);
});

test('stream: old batch replay matching an occupied raw run is rejected while a fresh different value continues', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000, 200000], 10);
  stream.ingestSamples('current', [300000, 400000], 20);
  // Fresh sample at the occupied desired slot with a different raw value must
  // not be mistaken for a duplicate just because the slot is occupied.
  const fresh = stream.ingestSamples('current', [500000], 20);
  assert.equal(fresh.accepted.length, 1);
  assert.equal(fresh.accepted[0].slot, 4);
  assert.equal(fresh.accepted[0].raw, 500000);

  const { stream: replayStream } = makeStream();
  replayStream.ingestSamples('current', [100000, 200000], 10);
  replayStream.ingestSamples('current', [300000, 400000], 20);
  const replay = replayStream.ingestSamples('current', [100000, 200000], 20);
  assert.equal(replay.accepted.length, 0);
  assert.deepEqual(replay.rejected.map((entry) => entry.slot), [0, 1]);
  assert.equal(replayStream.stats().rawSize, 4);

  // A batch sharing only the first occupied raw value must not be treated as
  // an old-batch replay: every element must match the occupied raw run.
  const nearMatch = replayStream.ingestSamples('current', [100000, 999999], 20);
  assert.equal(nearMatch.accepted.length, 2);
  assert.deepEqual(nearMatch.accepted.map((sample) => [sample.slot, sample.raw]), [[4, 100000], [5, 999999]]);
  assert.equal(replayStream.stats().filtered['late-sample'], 2);
});

test('stream: lastBatch state ignores backdated fills and advances after all-filtered batches', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  const first = stream.ingestSamples('current', [100000, -1, 300000], 20);
  assert.deepEqual(first.accepted.map((sample) => sample.slot), [0, 2]);
  const fill = stream.ingestSamples('current', [200000], 10);
  assert.equal(fill.accepted.length, 1);
  assert.equal(fill.accepted[0].slot, 1);

  const replay = stream.ingestSamples('current', [100000, -1, 300000], 20);
  assert.equal(replay.accepted.length, 0);
  assert.deepEqual(
    replay.rejected.map((entry) => [entry.index, entry.reason, entry.slot]),
    [[0, 'late-sample', 0], [1, 'negative-value', 1], [2, 'late-sample', 2]],
  );
  assert.equal(stream.stats().rawSize, 3);

  const { stream: filteredStream } = makeStream();
  filteredStream.ingestSamples('current', [100000, 200000], 10);
  const allFiltered = filteredStream.ingestSamples('current', [-1, -2], 20);
  assert.equal(allFiltered.accepted.length, 0);
  assert.deepEqual(allFiltered.rejected.map((entry) => [entry.slot, entry.tMs]), [[2, 20], [3, 30]]);
  const repeat = filteredStream.ingestSamples('current', [-1, -2], 20);
  assert.equal(repeat.accepted.length, 0);
  assert.deepEqual(
    repeat.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[0, 'negative-value', 2, 20], [1, 'negative-value', 3, 30]],
  );
});

test('stream: accepted samples retain original batchLength and overflow filter gaps use canonical slot time', () => {
  const { stream } = makeStream();
  const result = stream.ingestSamples('current', [100000, -1, 200000, 300000], 0);
  assert.equal(result.accepted.length, 3);
  assert.deepEqual(
    result.accepted.map((sample) => [sample.sourceIndex, sample.batchLength, sample.slot]),
    [[0, 4, 0], [2, 4, 2], [3, 4, 3]],
  );
  assert.deepEqual(
    result.rejected.map((entry) => [entry.index, entry.reason, entry.slot]),
    [[1, 'negative-value', 1]],
  );

  const profile = {
    ...EMK850_PROFILE,
    limits: { ...EMK850_PROFILE.limits, maxPendingFrames: 1 },
  };
  const { stream: overflowStream } = makeStream({ profile });
  const oversized = overflowStream.ingestSamples(
    'current',
    Array.from({ length: 16 }, (_, index) => 100000 + index),
    0,
  );
  assert.equal(oversized.accepted.length, 14);
  assert.deepEqual(
    oversized.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[14, 'overflow', 14, 140], [15, 'overflow', 15, 150]],
  );
  const overflowGaps = overflowStream.gaps()
    .filter((gap) => gap.kind === 'filter' && gap.reason === 'overflow' && gap.channel === 'current');
  assert.deepEqual(
    overflowGaps.map((gap) => [gap.atMs, gap.startMs, gap.endMs]),
    [[140, 140, 150], [150, 150, 160]],
  );
  assert.equal(overflowStream.stats().filtered.overflow, 2);
});

test('stream: epoch-scoped missing gaps are isolated when canonical times coincide', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  stream.ingestSamples('voltage', [960], 0);
  stream.ingestSamples('voltage', [980], 20);
  const epoch0Missing = () => stream.gaps()
    .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples' && gap.channel === 'voltage')
    .map((gap) => [gap.startMs, gap.endMs]);
  assert.deepEqual(epoch0Missing(), [[10, 20]]);

  // New epoch with the same canonical base (0) recreates the same [10,20]
  // interval; filling it must not retract the epoch-0 gap.
  stream.markDiscontinuity('pause', 0);
  stream.ingestSamples('voltage', [961], 0);
  stream.ingestSamples('voltage', [981], 20);
  assert.deepEqual(epoch0Missing(), [[10, 20], [10, 20]]);
  const fill = stream.ingestSamples('voltage', [971], 10);
  assert.equal(fill.accepted.length, 1);
  assert.equal(fill.accepted[0].slot, 1);
  assert.equal(fill.accepted[0].epoch, 1);
  assert.deepEqual(epoch0Missing(), [[10, 20]]);
});

test('stream: deterministic random differential covers fractional periods, same-chunk frames, prefix replays and late mixed fills', () => {
  let seed = 349;
  const nextRandom = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  const period = 1000 / 300;
  const lateWindowSlots = 8;

  for (let iteration = 0; iteration < 12; iteration += 1) {
    const { stream } = makeStream({
      lateWindowSlots,
      maxEvents: 512,
      rawCapacity: 512,
    });
    assert.equal(stream.setRate(300, 0).ok, true);

    let nextValue = 100000;
    const freshValue = () => {
      nextValue += 1 + Math.floor(nextRandom() * 5);
      return nextValue;
    };
    const invalidEntry = () => {
      const roll = nextRandom();
      if (roll < 0.34) return { raw: -1, reason: 'negative-value' };
      if (roll < 0.67) return { raw: Number.NaN, reason: 'nan' };
      return { raw: 2_000_000_000, reason: 'out-of-range' };
    };
    const validEntry = () => ({ raw: freshValue(), reason: null });
    const mixedEntries = (length, { trailingInvalid = false, invalidChance = 0.25 } = {}) => {
      const entries = [];
      for (let index = 0; index < length; index += 1) {
        entries.push(nextRandom() < invalidChance ? invalidEntry() : validEntry());
      }
      if (trailingInvalid) entries[length - 1] = invalidEntry();
      return entries;
    };

    const occupied = new Map();
    const expectedAccepted = [];
    const expectedFiltered = {
      'negative-value': 0,
      nan: 0,
      'out-of-range': 0,
      'late-sample': 0,
    };
    let consumedEnd = -1;
    let lastArrivalTime = null;
    let lastBatch = null;

    const modelBatch = (entries, batchStart, at, { backdated = false } = {}) => {
      const batchLength = entries.length;
      const batchEnd = batchStart + batchLength - 1;
      const prevConsumed = consumedEnd;
      const prevArrival = lastArrivalTime;
      const acceptedDetails = [];
      const rejectedDetails = [];
      for (let index = 0; index < batchLength; index += 1) {
        const slot = batchStart + index;
        const entry = entries[index];
        if (entry.reason !== null) {
          expectedFiltered[entry.reason] += 1;
          rejectedDetails.push([index, entry.reason, slot, slot * period]);
          continue;
        }
        if (occupied.has(slot)) {
          expectedFiltered['late-sample'] += 1;
          rejectedDetails.push([index, 'late-sample', slot, slot * period]);
          continue;
        }
        occupied.set(slot, entry.raw);
        const detail = {
          slot,
          tMs: slot * period,
          raw: entry.raw,
          sourceIndex: index,
          batchLength,
        };
        expectedAccepted.push(detail);
        acceptedDetails.push(detail);
      }
      consumedEnd = Math.max(prevConsumed, batchEnd);
      lastArrivalTime = prevArrival === null ? at : Math.max(prevArrival, at);
      if (!backdated && (acceptedDetails.length > 0 || batchEnd > prevConsumed)) {
        lastBatch = {
          startSlot: batchStart,
          endSlot: batchEnd,
          raws: entries.map((entry) => entry.raw),
          allValid: entries.every((entry) => entry.reason === null),
        };
      }
      return { acceptedDetails, rejectedDetails };
    };

    const runModeledBatch = (entries, batchStart, at, options = {}) => {
      const model = modelBatch(entries, batchStart, at, options);
      const result = stream.ingestSamples('current', entries.map((entry) => entry.raw), at);
      assert.deepEqual(
        result.accepted.map((sample) => ({
          slot: sample.slot,
          tMs: sample.tMs,
          raw: sample.raw,
          sourceIndex: sample.sourceIndex,
          batchLength: sample.batchLength,
        })),
        model.acceptedDetails,
      );
      assert.deepEqual(
        result.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
        model.rejectedDetails,
      );
    };

    for (let cycle = 0; cycle < 3; cycle += 1) {
      // On-time all-valid batch establishes a fresh previous batch.
      const seedLength = 2 + Math.floor(nextRandom() * 3);
      const seedStart = consumedEnd + 1;
      const seedEnd = seedStart + seedLength - 1;
      const seedAt = (seedEnd + 0.5) * period;
      const seedEntries = mixedEntries(seedLength, { invalidChance: 0 });
      runModeledBatch(seedEntries, seedStart, seedAt);
      const lastRaw = seedEntries[seedEntries.length - 1].raw;

      // Same-chunk consecutive legal frame at the frozen clock with a shared
      // boundary sample and fresh tail samples.
      const sameLength = 2 + Math.floor(nextRandom() * 2);
      const sameEntries = [{ raw: lastRaw, reason: null }];
      for (let index = 1; index < sameLength; index += 1) sameEntries.push(validEntry());
      const sameStart = Math.max(0, Math.floor(seedAt / period) - (sameLength - 1));
      const sameExpectedStart = Math.max(sameStart, consumedEnd + 1);
      runModeledBatch(sameEntries, sameExpectedStart, seedAt);

      // Same-clock shorter prefix replay is rejected on its original slots.
      const prefixLength = 1 + Math.floor(nextRandom() * (sameLength - 1));
      const prefixEntries = sameEntries.slice(0, prefixLength);
      runModeledBatch(prefixEntries, lastBatch.startSlot, seedAt);

      // On-time batch after a skipped gap, with mixed filters and a trailing
      // hole; the trailing filtered slot still consumes its nominal slot.
      const gapSlots = 1 + Math.floor(nextRandom() * 2);
      const gapLength = 2 + Math.floor(nextRandom() * 3);
      const gapStart = consumedEnd + 1 + gapSlots;
      const gapEnd = gapStart + gapLength - 1;
      const gapAt = (gapEnd + 0.5) * period;
      const gapEntries = mixedEntries(gapLength, { trailingInvalid: true, invalidChance: 0.3 });
      runModeledBatch(gapEntries, gapStart, gapAt);

      // Backdated late batch inside the window fills holes / trailing holes
      // and mixes filtered entries with valid late samples.
      const holes = [];
      for (let slot = Math.max(0, consumedEnd - lateWindowSlots); slot < consumedEnd; slot += 1) {
        if (!occupied.has(slot)) holes.push(slot);
      }
      if (holes.length > 0) {
        const targetEndSlot = holes[Math.floor(nextRandom() * holes.length)];
        const lateLength = 1 + Math.floor(nextRandom() * 3);
        const lateStart = Math.max(0, targetEndSlot - (lateLength - 1));
        const lateAt = (targetEndSlot + 0.5) * period;
        const lateEntries = mixedEntries(lateLength, { invalidChance: 0.35 });
        runModeledBatch(lateEntries, lateStart, lateAt, { backdated: true });
      }

      // Same-chunk consecutive frame after the late fill, frozen again at the
      // latest arrival clock; mixed filters incl. trailing holes.
      const tailLength = 1 + Math.floor(nextRandom() * 3);
      const tailStart = Math.max(
        0,
        Math.floor(lastArrivalTime / period) - (tailLength - 1),
      );
      const tailExpectedStart = Math.max(tailStart, consumedEnd + 1);
      const tailEntries = mixedEntries(tailLength, { invalidChance: 0.25 });
      runModeledBatch(tailEntries, tailExpectedStart, lastArrivalTime);
    }

    const raw = stream.readRaw({ limit: 1000 });
    assert.equal(raw.ok, true);
    assert.deepEqual(
      raw.value.samples.map((sample) => ({
        slot: sample.slot,
        tMs: sample.tMs,
        raw: sample.raw,
        sourceIndex: sample.sourceIndex,
        batchLength: sample.batchLength,
      })),
      expectedAccepted,
    );

    const acceptedSlots = [...occupied.keys()].sort((left, right) => left - right);
    const expectedGaps = [];
    for (let index = 0; index < acceptedSlots.length - 1; index += 1) {
      if (acceptedSlots[index + 1] > acceptedSlots[index] + 1) {
        const startSlot = acceptedSlots[index] + 1;
        const endSlot = acceptedSlots[index + 1];
        expectedGaps.push([
          startSlot * period,
          endSlot * period,
          endSlot * period - startSlot * period,
        ]);
      }
    }
    const actualMissing = stream.gaps()
      .filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples' && gap.channel === 'current')
      .map((gap) => [gap.startMs, gap.endMs, gap.durationMs])
      .sort((left, right) => (left[0] - right[0]) || (left[1] - right[1]));
    expectedGaps.sort((left, right) => (left[0] - right[0]) || (left[1] - right[1]));
    assert.deepEqual(actualMissing, expectedGaps);
    for (const gap of actualMissing) {
      assert.ok(gap[2] > period / 2, `no float-fragment gap expected: ${gap[0]}..${gap[1]}`);
    }

    const filtered = stream.stats().filtered;
    for (const reason of Object.keys(expectedFiltered)) {
      assert.equal(filtered[reason], expectedFiltered[reason], `filtered ${reason}`);
    }
  }
});
