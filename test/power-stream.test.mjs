import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { EMK850_PROFILE, createEmk850Adapter, normalizePowerDevice } from '../host/power-emk850-adapter.js';
import { createPowerAnalyzerStream, nextDown } from '../host/power-analyzer-stream.js';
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

test('stream: non-backdated same-time repeated frame is accepted as new continuation slots', () => {
  const { stream } = makeStream();
  const first = stream.ingestSamples('current', [100000, 200000], 10);
  assert.deepEqual(first.accepted.map((sample) => sample.slot), [0, 1]);

  // The protocol carries no frame sequence or retransmit identity, so equal raw
  // ADC values cannot prove a replay. This repeated frame is therefore kept as
  // the next legal consecutive frame (slots 2, 3) instead of being dropped or
  // rewinding onto occupied slots. The raw ambiguity is only recorded as an
  // uncertainty counter and never discards legal samples.
  const repeated = stream.ingestSamples('current', [100000, 200000], 10);
  assert.equal(repeated.rejected.length, 0);
  assert.deepEqual(
    repeated.accepted.map((sample) => [sample.slot, sample.tMs, sample.raw]),
    [[2, 20, 100000], [3, 30, 200000]],
  );
  assert.equal(stream.stats().rawSize, 4);
  assert.equal(stream.stats().filtered['late-sample'], 0);
  assert.equal(stream.stats().unverifiedReplaySuspects, 2);
  assert.deepEqual(stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot), [0, 1, 2, 3]);

  const buckets = stream.readBuckets({ fromMs: 0, toMs: 50, bucketMs: 10 });
  assert.equal(buckets.ok, true);
  const occupied = buckets.value.buckets.filter((bucket) => bucket.sampleCount > 0);
  assert.deepEqual(occupied.map((bucket) => bucket.index), [0, 1, 2, 3]);
  assert.deepEqual(occupied.map((bucket) => bucket.current.count), [1, 1, 1, 1]);

  const next = stream.ingestSamples('current', [300000], 20);
  assert.equal(next.accepted.length, 1);
  assert.equal(next.accepted[0].slot, 4);
  assert.deepEqual(stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot), [0, 1, 2, 3, 4]);
});

test('stream: non-backdated overlapping frame continues at next unconsumed slots without raw alignment', () => {
  const { stream } = makeStream();
  const first = stream.ingestSamples('current', [100000, 200000], 10);
  assert.deepEqual(first.accepted.map((sample) => sample.slot), [0, 1]);

  // Shared boundary value 200000 is a legal repeated reading, not replay
  // evidence: both samples continue at slots 2, 3.
  const overlap = stream.ingestSamples('current', [200000, 300000], 20);
  assert.equal(overlap.rejected.length, 0);
  assert.deepEqual(
    overlap.accepted.map((sample) => [sample.slot, sample.tMs, sample.raw, sample.sourceIndex]),
    [[2, 20, 200000, 0], [3, 30, 300000, 1]],
  );
  // Nominal slots 1..2 overlap the consumed span (slot 0..1): one sample of
  // the arrival-derived span falls on an already consumed slot.
  assert.equal(stream.stats().unverifiedReplaySuspects, 1);

  const repeat = stream.ingestSamples('current', [200000, 300000], 20);
  assert.equal(repeat.rejected.length, 0);
  assert.deepEqual(
    repeat.accepted.map((sample) => [sample.slot, sample.raw]),
    [[4, 200000], [5, 300000]],
  );
  assert.equal(stream.stats().unverifiedReplaySuspects, 3);
  assert.deepEqual(
    stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot),
    [0, 1, 2, 3, 4, 5],
  );

  const next = stream.ingestSamples('current', [400000], 30);
  assert.equal(next.accepted.length, 1);
  assert.equal(next.accepted[0].slot, 6);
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

test('stream: deterministic random differential maintains missing-samples gap model across fills and repeated frames', () => {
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
  const lateWindowSlots = 4;
  const scale = { current: 100000, voltage: 100 };

  for (let iteration = 0; iteration < 20; iteration += 1) {
    const { stream } = makeStream({ rawCapacity: 512, maxEvents: 512, lateWindowSlots });
    const expectedRaw = [];
    const slotValues = { current: new Map(), voltage: new Map() };
    const occupiedByChannel = { current: new Map(), voltage: new Map() };
    const consumedEndByChannel = { current: -1, voltage: -1 };
    const lastArrivalByChannel = { current: null, voltage: null };
    const expectedFiltered = { 'negative-value': 0, nan: 0, 'out-of-range': 0, 'late-sample': 0 };
    let slotCursor = 0;
    let maxSlotSeen = -1;

    // Independent oracle for slot assignment: non-backdated batches continue at
    // max(desiredStart, previousConsumed + 1); backdated batches keep their
    // nominal slots inside the late window and are rejected outside it.
    const ingestModeled = (channel, entries, at) => {
      const result = stream.ingestSamples(channel, entries.map((entry) => entry.raw), at);
      const length = entries.length;
      const currentSlot = Math.max(0, Math.floor((at / periodMs) + 1e-9));
      const desiredStart = Math.max(0, currentSlot - (length - 1));
      const nominalEnd = desiredStart + length - 1;
      const previousConsumed = consumedEndByChannel[channel];
      const previousArrival = lastArrivalByChannel[channel];
      const backdated = previousArrival !== null && at < previousArrival;
      const acceptedDetails = [];
      const rejectedDetails = [];
      let start = desiredStart;
      if (backdated && previousConsumed - nominalEnd > lateWindowSlots) {
        for (let index = 0; index < length; index += 1) {
          const slot = desiredStart + index;
          expectedFiltered['late-sample'] += 1;
          rejectedDetails.push([index, 'late-sample', slot, slot * periodMs]);
        }
      } else {
        start = backdated ? desiredStart : Math.max(desiredStart, previousConsumed + 1);
        const occupied = occupiedByChannel[channel];
        for (let index = 0; index < length; index += 1) {
          const slot = start + index;
          const tMs = slot * periodMs;
          const entry = entries[index];
          if (entry.reason !== null) {
            expectedFiltered[entry.reason] += 1;
            rejectedDetails.push([index, entry.reason, slot, tMs]);
            continue;
          }
          if (occupied.has(slot)) {
            expectedFiltered['late-sample'] += 1;
            rejectedDetails.push([index, 'late-sample', slot, tMs]);
            continue;
          }
          occupied.set(slot, entry.raw);
          slotValues[channel].set(slot, entry.raw);
          expectedRaw.push({ channel, raw: entry.raw, slot, tMs, sourceIndex: index });
          acceptedDetails.push({
            slot,
            tMs,
            raw: entry.raw,
            sourceIndex: index,
            batchLength: length,
          });
          if (slot > maxSlotSeen) maxSlotSeen = slot;
        }
        consumedEndByChannel[channel] = Math.max(previousConsumed, start + length - 1);
        lastArrivalByChannel[channel] = previousArrival === null ? at : Math.max(previousArrival, at);
      }
      assert.deepEqual(
        result.accepted.map((sample) => ({
          slot: sample.slot,
          tMs: sample.tMs,
          raw: sample.raw,
          sourceIndex: sample.sourceIndex,
          batchLength: sample.batchLength,
        })),
        acceptedDetails,
      );
      assert.deepEqual(
        result.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
        rejectedDetails,
      );
      return { start, rejected: rejectedDetails.length > 0 && acceptedDetails.length === 0 };
    };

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
        const batch = ingestModeled(channel, entries, at);
        const holes = [];
        for (let index = 0; index < length; index += 1) {
          if (entries[index].valid) continue;
          const slot = batch.start + index;
          if (index < length - 1 && slot * periodMs < at && !slotValues[channel].has(slot)) {
            holes.push({ slot, tMs: slot * periodMs });
          }
        }
        if (holes.length > 0 && nextRandom() < 0.75) {
          const hole = holes[Math.floor(nextRandom() * holes.length)];
          const rawValue = channel === 'current' ? validCurrent() : validVoltage();
          const late = ingestModeled(channel, [{ raw: rawValue, reason: null, valid: true }], hole.tMs);
          assert.equal(late.rejected, false);
          assert.equal(late.start, hole.slot);
          assert.equal(slotValues[channel].get(hole.slot), rawValue);
        }
        const hasDistinctValues = new Set(raws).size > 1;
        if (entries.every((entry) => entry.valid) && hasDistinctValues && nextRandom() < 0.5) {
          // Same-clock repeated frame is a legal new consecutive frame; the
          // oracle derives its start from max(desiredStart, consumedEnd + 1).
          const consumedBefore = consumedEndByChannel[channel];
          const repeated = ingestModeled(channel, entries, at);
          assert.equal(repeated.rejected, false);
          assert.ok(repeated.start >= consumedBefore + 1, 'repeated frame continues above consumed slots');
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
    const lastSlot = Math.max(slotCursor - 1, maxSlotSeen);
    const toMs = Math.ceil(((lastSlot + 1) * periodMs) / width) * width;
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

test('stream: same-clock shorter and prefix frames are accepted as legal new frames without replay rejection', () => {
  const { stream } = makeStream();
  const first = stream.ingestSamples('current', [100000, 200000, 300000], 20);
  assert.deepEqual(first.accepted.map((sample) => sample.slot), [0, 1, 2]);

  // Shorter frames are legal device output (1..maxSamplesPerFrame); without
  // frame/sequence identity they are kept as the next consecutive frames
  // instead of being classified as a shortened replay of the previous batch.
  const shorter = stream.ingestSamples('current', [100000, 200000], 20);
  assert.equal(shorter.rejected.length, 0);
  assert.deepEqual(
    shorter.accepted.map((sample) => [sample.slot, sample.tMs, sample.raw]),
    [[3, 30, 100000], [4, 40, 200000]],
  );
  const prefix = stream.ingestSamples('current', [100000], 20);
  assert.equal(prefix.rejected.length, 0);
  assert.deepEqual(
    prefix.accepted.map((sample) => [sample.slot, sample.tMs, sample.raw]),
    [[5, 50, 100000]],
  );
  assert.equal(stream.stats().rawSize, 6);
  assert.equal(stream.stats().filtered['late-sample'], 0);
  // Arrival-derived nominal spans overlapped consumed slots for both repeated
  // frames (2 + 1 samples): recorded as unverified uncertainty, never dropped.
  assert.equal(stream.stats().unverifiedReplaySuspects, 3);
  assert.deepEqual(
    stream.readRaw({ limit: 10 }).value.samples.map((sample) => sample.slot),
    [0, 1, 2, 3, 4, 5],
  );
  const missing = stream.gaps().filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
  assert.deepEqual(missing, []);
});

test('stream: non-backdated repeated old batch continues at next unconsumed slots and fresh values continue too', () => {
  const { stream } = makeStream();
  stream.ingestSamples('current', [100000, 200000], 10);
  stream.ingestSamples('current', [300000, 400000], 20);
  // Fresh sample at the nominal desired slot continues at the next unconsumed
  // slot rather than being mistaken for a duplicate of an occupied slot.
  const fresh = stream.ingestSamples('current', [500000], 20);
  assert.equal(fresh.rejected.length, 0);
  assert.equal(fresh.accepted.length, 1);
  assert.equal(fresh.accepted[0].slot, 4);
  assert.equal(fresh.accepted[0].raw, 500000);

  const { stream: repeatStream } = makeStream();
  repeatStream.ingestSamples('current', [100000, 200000], 10);
  repeatStream.ingestSamples('current', [300000, 400000], 20);
  // A repeated old batch is accepted as new consecutive frames; the stream
  // records potential raw ambiguity only as non-destructive uncertainty.
  const repeated = repeatStream.ingestSamples('current', [100000, 200000], 20);
  assert.equal(repeated.rejected.length, 0);
  assert.deepEqual(
    repeated.accepted.map((sample) => [sample.slot, sample.raw]),
    [[4, 100000], [5, 200000]],
  );
  assert.equal(repeatStream.stats().rawSize, 6);
  assert.equal(repeatStream.stats().filtered['late-sample'], 0);

  const nearMatch = repeatStream.ingestSamples('current', [100000, 999999], 20);
  assert.equal(nearMatch.rejected.length, 0);
  assert.deepEqual(nearMatch.accepted.map((sample) => [sample.slot, sample.raw]), [[6, 100000], [7, 999999]]);
  assert.equal(repeatStream.stats().filtered['late-sample'], 0);
});

test('stream: backdated fills keep window semantics while repeated and filtered frames advance slots', () => {
  const { stream } = makeStream({ lateWindowSlots: 2 });
  const first = stream.ingestSamples('current', [100000, -1, 300000], 20);
  assert.deepEqual(first.accepted.map((sample) => sample.slot), [0, 2]);
  // Arrival clock 10 < previous arrival 20: true backdated hole fill keeps its
  // nominal slot 1 and retracts the missing gap.
  const fill = stream.ingestSamples('current', [200000], 10);
  assert.equal(fill.accepted.length, 1);
  assert.equal(fill.accepted[0].slot, 1);
  assert.deepEqual(stream.gaps().filter((gap) => gap.reason === 'missing-samples'), []);

  // Same elapsed clock as the original batch (not backdated) is treated as a
  // new consecutive frame at slots 3..5; the filtered -1 still leaves its own
  // hole and is not accepted.
  const repeat = stream.ingestSamples('current', [100000, -1, 300000], 20);
  assert.deepEqual(repeat.accepted.map((sample) => [sample.slot, sample.raw]), [[3, 100000], [5, 300000]]);
  assert.deepEqual(
    repeat.rejected.map((entry) => [entry.index, entry.reason, entry.slot]),
    [[1, 'negative-value', 4]],
  );
  assert.equal(stream.stats().rawSize, 5);
  assert.equal(stream.stats().filtered['late-sample'], 0);

  const { stream: filteredStream } = makeStream();
  filteredStream.ingestSamples('current', [100000, 200000], 10);
  const allFiltered = filteredStream.ingestSamples('current', [-1, -2], 20);
  assert.equal(allFiltered.accepted.length, 0);
  assert.deepEqual(allFiltered.rejected.map((entry) => [entry.slot, entry.tMs]), [[2, 20], [3, 30]]);
  // Even after an all-filtered batch the next frame continues above the
  // consumed nominal span rather than reusing those slots.
  const repeatFiltered = filteredStream.ingestSamples('current', [-1, -2], 20);
  assert.equal(repeatFiltered.accepted.length, 0);
  assert.deepEqual(
    repeatFiltered.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
    [[0, 'negative-value', 4, 40], [1, 'negative-value', 5, 50]],
  );
  assert.equal(filteredStream.stats().filtered['negative-value'], 4);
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

test('stream: deterministic random differential derives non-backdated and backdated batch starts independently', () => {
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
    let lastArrival = null;

    // Independent slot-assignment oracle derived only from arrival time and
    // model state (never from the stream's own bookkeeping):
    //   non-backdated: batchStart = max(desiredStartSlot, previousBatchSlot + 1)
    //   backdated within late window: batchStart = nominal desiredStartSlot
    //   backdated outside late window: whole batch rejected as late-sample
    const modelBatch = (entries, at, { sameClockFrame = false } = {}) => {
      const batchLength = entries.length;
      const currentSlot = Math.max(0, Math.floor((at / period) + 1e-9));
      const desiredStartSlot = Math.max(0, currentSlot - (batchLength - 1));
      const nominalEndSlot = desiredStartSlot + batchLength - 1;
      const previousConsumed = consumedEnd;
      const previousArrival = lastArrival;
      const backdated = previousArrival !== null && at < previousArrival;
      const acceptedDetails = [];
      const rejectedDetails = [];
      let nextConsumed = previousConsumed;
      let nextArrival = previousArrival === null ? at : Math.max(previousArrival, at);
      if (backdated) {
        const lateBySlots = previousConsumed - nominalEndSlot;
        if (lateBySlots > lateWindowSlots) {
          for (let index = 0; index < batchLength; index += 1) {
            const slot = desiredStartSlot + index;
            expectedFiltered['late-sample'] += 1;
            rejectedDetails.push([index, 'late-sample', slot, slot * period]);
          }
          // Stream returns before committing arrival/slot state on rejection.
          nextConsumed = previousConsumed;
          nextArrival = previousArrival;
        } else {
          const batchStart = desiredStartSlot;
          const batchEnd = batchStart + batchLength - 1;
          for (let index = 0; index < batchLength; index += 1) {
            const slot = batchStart + index;
            const tMs = slot * period;
            const entry = entries[index];
            if (entry.reason !== null) {
              expectedFiltered[entry.reason] += 1;
              rejectedDetails.push([index, entry.reason, slot, tMs]);
              continue;
            }
            if (occupied.has(slot)) {
              expectedFiltered['late-sample'] += 1;
              rejectedDetails.push([index, 'late-sample', slot, tMs]);
              continue;
            }
            occupied.set(slot, entry.raw);
            const detail = { slot, tMs, raw: entry.raw, sourceIndex: index, batchLength };
            expectedAccepted.push(detail);
            acceptedDetails.push(detail);
          }
          nextConsumed = Math.max(previousConsumed, batchEnd);
        }
      } else {
        const batchStart = Math.max(desiredStartSlot, previousConsumed + 1);
        if (sameClockFrame) {
          assert.equal(batchStart, previousConsumed + 1, 'frozen-clock frame continues at next unconsumed slot');
        }
        const batchEnd = batchStart + batchLength - 1;
        for (let index = 0; index < batchLength; index += 1) {
          const slot = batchStart + index;
          const tMs = slot * period;
          const entry = entries[index];
          if (entry.reason !== null) {
            expectedFiltered[entry.reason] += 1;
            rejectedDetails.push([index, entry.reason, slot, tMs]);
            continue;
          }
          if (occupied.has(slot)) {
            expectedFiltered['late-sample'] += 1;
            rejectedDetails.push([index, 'late-sample', slot, tMs]);
            continue;
          }
          occupied.set(slot, entry.raw);
          const detail = { slot, tMs, raw: entry.raw, sourceIndex: index, batchLength };
          expectedAccepted.push(detail);
          acceptedDetails.push(detail);
        }
        nextConsumed = Math.max(previousConsumed, batchEnd);
      }
      consumedEnd = nextConsumed;
      lastArrival = nextArrival;
      const result = stream.ingestSamples('current', entries.map((entry) => entry.raw), at);
      assert.deepEqual(
        result.accepted.map((sample) => ({
          slot: sample.slot,
          tMs: sample.tMs,
          raw: sample.raw,
          sourceIndex: sample.sourceIndex,
          batchLength: sample.batchLength,
        })),
        acceptedDetails,
      );
      assert.deepEqual(
        result.rejected.map((entry) => [entry.index, entry.reason, entry.slot, entry.tMs]),
        rejectedDetails,
      );
    };

    for (let cycle = 0; cycle < 3; cycle += 1) {
      // On-time all-valid batch establishes a fresh previous batch.
      const seedLength = 2 + Math.floor(nextRandom() * 3);
      const seedStart = consumedEnd + 1;
      const seedAt = (seedStart + seedLength - 1 + 0.5) * period;
      const seedEntries = mixedEntries(seedLength, { invalidChance: 0 });
      modelBatch(seedEntries, seedAt);
      const lastRaw = seedEntries[seedEntries.length - 1].raw;

      // Same-clock frame sharing the previous boundary value plus fresh tail
      // samples: accepted as a new consecutive frame at next unconsumed slots.
      const boundaryLength = 2 + Math.floor(nextRandom() * 2);
      const boundaryEntries = [{ raw: lastRaw, reason: null }];
      for (let index = 1; index < boundaryLength; index += 1) boundaryEntries.push(validEntry());
      modelBatch(boundaryEntries, seedAt, { sameClockFrame: true });

      // Same-clock identical repeat of the seed frame: still a legal frame.
      modelBatch(seedEntries, seedAt, { sameClockFrame: true });

      // Same-clock shorter prefix frame: legal device output, not a replay.
      const prefixLength = 1 + Math.floor(nextRandom() * (seedLength - 1));
      modelBatch(seedEntries.slice(0, prefixLength), seedAt, { sameClockFrame: true });

      // On-time batch after a skipped gap, with mixed filters and a trailing
      // hole; the trailing filtered slot still consumes its nominal slot.
      const gapSlots = 1 + Math.floor(nextRandom() * 2);
      const gapLength = 2 + Math.floor(nextRandom() * 3);
      const gapStart = consumedEnd + 1 + gapSlots;
      const gapAt = (gapStart + gapLength - 1 + 0.5) * period;
      const gapEntries = mixedEntries(gapLength, { trailingInvalid: true, invalidChance: 0.3 });
      modelBatch(gapEntries, gapAt);

      // Backdated late batch inside the window keeps its nominal slots,
      // filling holes and rejecting occupied slots as late-sample.
      const lateLength = 1 + Math.floor(nextRandom() * 3);
      const maxTargetEnd = Math.max(lateLength - 1, consumedEnd - 1);
      const minTargetEnd = Math.max(lateLength - 1, consumedEnd - 1 - lateWindowSlots);
      const targetEndSlot = minTargetEnd + Math.floor(nextRandom() * (maxTargetEnd - minTargetEnd + 1));
      const lateAt = (targetEndSlot + 0.5) * period;
      const lateEntries = mixedEntries(lateLength, { invalidChance: 0.35 });
      modelBatch(lateEntries, lateAt);

      // Backdated batch outside the window is rejected whole with late-sample.
      const outLength = 1 + Math.floor(nextRandom() * 3);
      const outNominalEnd = consumedEnd - lateWindowSlots - 2;
      if (outNominalEnd >= outLength - 1) {
        const outAt = (outNominalEnd + 0.5) * period;
        modelBatch(mixedEntries(outLength, { invalidChance: 0.2 }), outAt);
      }

      // Same-clock tail frame at the latest committed arrival: frozen clock
      // still continues at the next unconsumed slot, never rewinding.
      const tailLength = 1 + Math.floor(nextRandom() * 3);
      const tailEntries = mixedEntries(tailLength, { invalidChance: 0.25 });
      modelBatch(tailEntries, lastArrival, { sameClockFrame: true });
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

test('stream: legal consecutive frame shapes keep every raw sample and preserve slot pairing', () => {
  // (a) Same arrival, shared boundary value: both frames are kept on slots 0..3.
  const sameArrival = makeStream();
  sameArrival.stream.ingestSamples('voltage', [960, 970], 0);
  sameArrival.stream.ingestSamples('voltage', [970, 980], 0);
  assert.deepEqual(
    sameArrival.stream.readRaw({ limit: 10 }).value.samples.map((sample) => [sample.slot, sample.raw]),
    [[0, 960], [1, 970], [2, 970], [3, 980]],
  );

  // (b) Advancing clock by one slot with a shared boundary value.
  const advancing = makeStream();
  advancing.stream.ingestSamples('current', [100000, 200000, 300000, 400000], 30);
  advancing.stream.ingestSamples('voltage', [960, 970], 0);
  advancing.stream.ingestSamples('voltage', [970, 980], 10);
  assert.deepEqual(
    advancing.stream.readRaw({ limit: 10 }).value.samples
      .filter((sample) => sample.channel === 'voltage')
      .map((sample) => [sample.slot, sample.raw]),
    [[0, 960], [1, 970], [2, 970], [3, 980]],
  );
  const advancingBucket = advancing.stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 }).value.buckets[0];
  assert.equal(advancingBucket.pairedCount, 4);
  assert.equal(advancingBucket.power.sum, 97.3);
  assert.equal(advancing.stream.stats().filtered['late-sample'], 0);

  // (c) Same chunk, two identical non-constant frames: all four slots kept.
  const identical = makeStream();
  identical.stream.ingestSamples('current', [100000, 200000, 300000, 400000], 30);
  identical.stream.ingestSamples('voltage', [960, 970], 0);
  identical.stream.ingestSamples('voltage', [960, 970], 0);
  assert.deepEqual(
    identical.stream.readRaw({ limit: 10 }).value.samples
      .filter((sample) => sample.channel === 'voltage')
      .map((sample) => [sample.slot, sample.raw]),
    [[0, 960], [1, 970], [2, 960], [3, 970]],
  );
  const identicalBucket = identical.stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 }).value.buckets[0];
  assert.equal(identicalBucket.pairedCount, 4);
  assert.equal(identicalBucket.power.sum, 96.6);
  assert.equal(identical.stream.stats().filtered['late-sample'], 0);
  assert.equal(identical.stream.stats().unverifiedReplaySuspects, 2);

  // (d) Same chunk, legal shorter frame (1 sample): kept as the third slot.
  const shorter = makeStream();
  shorter.stream.ingestSamples('current', [100000, 200000, 300000], 20);
  shorter.stream.ingestSamples('voltage', [960, 970], 0);
  shorter.stream.ingestSamples('voltage', [960], 0);
  assert.deepEqual(
    shorter.stream.readRaw({ limit: 10 }).value.samples
      .filter((sample) => sample.channel === 'voltage')
      .map((sample) => [sample.slot, sample.raw]),
    [[0, 960], [1, 970], [2, 960]],
  );
  const shorterBucket = shorter.stream.readBuckets({ fromMs: 0, toMs: 100, bucketMs: 100 }).value.buckets[0];
  assert.equal(shorterBucket.pairedCount, 3);
  assert.equal(shorterBucket.power.sum, 57.8);
  assert.equal(shorter.stream.stats().filtered['late-sample'], 0);
  assert.equal(shorter.stream.stats().unverifiedReplaySuspects, 1);
});

test('stream: 14-sample non-constant consecutive frames with equal boundary values keep every sample and slot', () => {
  const first = Array.from({ length: 14 }, (_, index) => 100000 + index);
  const second = Array.from({ length: 14 }, (_, index) => 100013 + index);
  assert.equal(first[first.length - 1], second[0]);
  for (const [label, secondAt] of [['same arrival', 130], ['advancing slot', 140]]) {
    const { stream } = makeStream({ lateWindowSlots: 2 });
    const a = stream.ingestSamples('current', first, 130);
    const b = stream.ingestSamples('current', second, secondAt);
    assert.deepEqual(a.accepted.map((sample) => sample.slot), Array.from({ length: 14 }, (_, index) => index), label);
    assert.deepEqual(b.accepted.map((sample) => sample.slot), Array.from({ length: 14 }, (_, index) => 14 + index), label);
    assert.equal(b.accepted[0].raw, 100013, label);
    assert.equal(stream.stats().rawSize, 28, label);
    assert.equal(stream.stats().filtered['late-sample'], 0, label);
    const raw = stream.readRaw({ limit: 100 });
    assert.equal(raw.ok, true, label);
    assert.deepEqual(raw.value.samples.map((sample) => sample.slot), Array.from({ length: 28 }, (_, index) => index), label);
    const missing = stream.gaps().filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
    assert.deepEqual(missing, [], label);
  }
});

test('session: identical, shorter and advancing-boundary frames keep every legal sample', async () => {
  const identical = makePowerSession();
  assert.equal((await identical.session.initialize()).ok, true);
  identical.transport.emitData(concatBytes(
    voltageFrame([960, 970]),
    voltageFrame([960, 970]),
  ));
  assert.deepEqual(
    identical.session.readRaw({ limit: 100 }).value.samples.map((sample) => [sample.slot, sample.raw]),
    [[0, 960], [1, 970], [2, 960], [3, 970]],
  );
  assert.equal(identical.session.stream.stats().filtered['late-sample'], 0);
  await identical.session.close();

  const shorter = makePowerSession();
  assert.equal((await shorter.session.initialize()).ok, true);
  shorter.transport.emitData(concatBytes(
    voltageFrame([960, 970]),
    voltageFrame([960]),
  ));
  assert.deepEqual(
    shorter.session.readRaw({ limit: 100 }).value.samples.map((sample) => [sample.slot, sample.raw]),
    [[0, 960], [1, 970], [2, 960]],
  );
  assert.equal(shorter.session.stream.stats().filtered['late-sample'], 0);
  await shorter.session.close();

  const advancing = makePowerSession();
  assert.equal((await advancing.session.initialize()).ok, true);
  advancing.transport.emitData(voltageFrame([960, 970]));
  advancing.advance(10);
  advancing.transport.emitData(voltageFrame([970, 980]));
  assert.deepEqual(
    advancing.session.readRaw({ limit: 100 }).value.samples.map((sample) => [sample.slot, sample.raw]),
    [[0, 960], [1, 970], [2, 970], [3, 980]],
  );
  assert.equal(advancing.session.stream.stats().filtered['late-sample'], 0);
  await advancing.session.close();
});

test('stream: fractional epoch base exact slot boundary uses canonical absolute comparison', () => {
  const base = 123.456789;
  const rate = 18;
  const period = 1000 / rate;
  const { stream } = makeStream({ lateWindowSlots: 4 });
  assert.equal(stream.setRate(rate, 0).ok, true);
  stream.markDiscontinuity('pause', base);
  const zero = stream.ingestSamples('current', [100000], base);
  assert.equal(zero.accepted[0].slot, 0);
  // (base + 9 * period - base) / period is 8.999999999999998 in IEEE-754.
  const exact = stream.ingestSamples('current', [200000], base + 9 * period);
  assert.equal(exact.accepted.length, 1);
  assert.equal(exact.accepted[0].slot, 9);
  assert.equal(exact.accepted[0].tMs, base + 9 * period);

  // A sample genuinely half a 1e-9 slot before the canonical boundary must
  // stay in the previous slot; the removed fixed epsilon lifted it to 9.
  const justBefore = makeStream({ lateWindowSlots: 4 });
  assert.equal(justBefore.stream.setRate(rate, 0).ok, true);
  justBefore.stream.markDiscontinuity('pause', base);
  const subEpsilon = justBefore.stream.ingestSamples(
    'current', [250000], base + (9 - 0.5e-9) * period,
  );
  assert.equal(subEpsilon.accepted.length, 1);
  assert.equal(subEpsilon.accepted[0].slot, 8);
  assert.ok(subEpsilon.accepted[0].tMs < base + 9 * period);

  const phaseCounterexample = makeStream({ lateWindowSlots: 4 });
  assert.equal(phaseCounterexample.stream.setRate(rate, 0).ok, true);
  phaseCounterexample.stream.markDiscontinuity('pause', base);
  const phase = phaseCounterexample.stream.ingestSamples(
    'current', [260000], base + 8.999999999499998 * period,
  );
  assert.equal(phase.accepted.length, 1);
  assert.equal(phase.accepted[0].slot, 8);

  const early = makeStream({ lateWindowSlots: 4 });
  assert.equal(early.stream.setRate(rate, 0).ok, true);
  early.stream.markDiscontinuity('pause', base);
  // A sample p/20 before the boundary must remain in the previous slot.
  const almost = early.stream.ingestSamples('current', [300000], base + 9 * period - period / 20);
  assert.equal(almost.accepted.length, 1);
  assert.equal(almost.accepted[0].slot, 8);

  const firstBoundary = makeStream({ lateWindowSlots: 4 });
  assert.equal(firstBoundary.stream.setRate(rate, 0).ok, true);
  firstBoundary.stream.markDiscontinuity('pause', base);
  const nearStart = firstBoundary.stream.ingestSamples('current', [310000], base + period / 20);
  assert.equal(nearStart.accepted[0].slot, 0);
});

test('stream: left-edge late fill retracts the gap head deterministically without a new seq', () => {
  const { stream } = makeStream({ lateWindowSlots: 3 });
  stream.ingestSamples('voltage', [960], 0);
  stream.ingestSamples('voltage', [980], 40);
  const missing = () => stream.gaps().filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
  const initial = missing();
  assert.equal(initial.length, 1);
  assert.deepEqual([initial[0].startMs, initial[0].endMs], [10, 40]);
  const originalSeq = initial[0].seq;

  // Filling the first slot of the gap leaves the single right segment. The
  // gap split emits the right segment in place, so it retains the original
  // event seq; the adjacency safety-net recompute finds the range already
  // indexed and does not append a duplicate event. (This is why the split's
  // right-segment emission is redundant with adjacency recompute for retained
  // upper neighbors, and the assertion pins its deterministic audit order.)
  const fill = stream.ingestSamples('voltage', [965], 10);
  assert.equal(fill.accepted.length, 1);
  assert.equal(fill.accepted[0].slot, 1);
  const after = missing();
  assert.equal(after.length, 1);
  assert.deepEqual([after[0].startMs, after[0].endMs], [20, 40]);
  assert.equal(after[0].seq, originalSeq);
});

test('stream: sequential legal ingestion has O(1) scan visits independent of window and ring size', () => {
  const runScenario = ({ pendingFrames, maxEvents, fillRing, frames, rateHz, timedSamples }) => {
    const profile = {
      ...EMK850_PROFILE,
      limits: { ...EMK850_PROFILE.limits, maxPendingFrames: pendingFrames, maxEvents },
    };
    const period = 1000 / rateHz;
    const warmupSlots = Math.min(pendingFrames * EMK850_PROFILE.framing.maxSamplesPerFrame, 4096) + 16;
    const runOnce = () => {
      let mono = 0;
      const stream = createPowerAnalyzerStream({
        profile,
        now: () => mono,
        sessionStartAt: 0,
        rateHz,
        lateWindowSlots: 2,
        rawCapacity: 65536,
        maxEvents,
        classifySample: (input) => adapter.classifySample(input),
      });
      let slot = 0;
      if (fillRing) {
        // Fill the bounded fact ring with filter facts (no missing gaps) to
        // prove the sequential path never scans the ring.
        for (let index = 0; index < maxEvents; index += 1) {
          const rejected = stream.ingestSamples('current', [-1], (slot + 0.25) * period);
          assert.equal(rejected.accepted.length, 0);
          slot += 1;
        }
      }
      for (let covered = 0; covered < warmupSlots; covered += frames) {
        const batch = Array.from({ length: frames }, () => 100000);
        const at = (slot + frames - 1 + 0.25) * period;
        const result = stream.ingestSamples('current', batch, at);
        assert.equal(result.accepted.length, frames);
        slot += frames;
      }
      const before = stream.stats().scanVisits;
      const started = performance.now();
      let acceptedSamples = 0;
      while (acceptedSamples < timedSamples) {
        const batch = Array.from({ length: frames }, () => 100000);
        const at = (slot + frames - 1 + 0.25) * period;
        const result = stream.ingestSamples('current', batch, at);
        assert.equal(result.accepted.length, frames);
        acceptedSamples += frames;
        slot += frames;
      }
      const elapsedMs = performance.now() - started;
      const after = stream.stats().scanVisits;
      const frameCount = acceptedSamples / frames;
      return {
        occupiedPerFrame: (after.occupied - before.occupied) / frameCount,
        gapPerFrame: (after.gap - before.gap) / frameCount,
        msPerSample: elapsedMs / acceptedSamples,
      };
    };
    const runs = [];
    for (let rep = 0; rep < 5; rep += 1) runs.push(runOnce());
    const ms = runs.map((entry) => entry.msPerSample).sort((left, right) => left - right);
    return {
      occupiedPerFrame: runs[0].occupiedPerFrame,
      gapPerFrame: runs[0].gapPerFrame,
      medianMsPerSample: ms[Math.floor(ms.length / 2)],
    };
  };

  // Single-sample steady stream: W = 14 vs W = 4096, E = 64 vs E = 4096.
  const smallSingle = runScenario({
    pendingFrames: 1, maxEvents: 64, fillRing: false, frames: 1, rateHz: 1000, timedSamples: 2000,
  });
  const largeSingle = runScenario({
    pendingFrames: 512, maxEvents: 4096, fillRing: true, frames: 1, rateHz: 1000, timedSamples: 2000,
  });
  assert.equal(smallSingle.gapPerFrame, 0);
  assert.equal(largeSingle.gapPerFrame, 0);
  assert.equal(smallSingle.occupiedPerFrame, 3);
  assert.equal(largeSingle.occupiedPerFrame, 3);
  assert.ok(
    largeSingle.medianMsPerSample <= smallSingle.medianMsPerSample * 10,
    `steady ns/sample must not scale with window/ring: small=${smallSingle.medianMsPerSample} large=${largeSingle.medianMsPerSample}`,
  );

  // 14-sample 10 kHz frames: W = 70 vs W = 4096, E = 64 vs E = 4096.
  const smallFrames = runScenario({
    pendingFrames: 5, maxEvents: 64, fillRing: false, frames: 14, rateHz: 10000, timedSamples: 14000,
  });
  const largeFrames = runScenario({
    pendingFrames: 512, maxEvents: 4096, fillRing: true, frames: 14, rateHz: 10000, timedSamples: 14000,
  });
  assert.equal(smallFrames.gapPerFrame, 0);
  assert.equal(largeFrames.gapPerFrame, 0);
  assert.equal(smallFrames.occupiedPerFrame, largeFrames.occupiedPerFrame);
  assert.ok(smallFrames.occupiedPerFrame <= 2 * 14 + 2);
  assert.ok(
    largeFrames.medianMsPerSample <= smallFrames.medianMsPerSample * 10,
    `frame ns/sample must not scale with window/ring: small=${smallFrames.medianMsPerSample} large=${largeFrames.medianMsPerSample}`,
  );
});

test('stream: 30000 canonical fractional-rate boundaries land on their exact slot and canonical time', () => {
  const rates = [1, 3, 7, 18, 30, 100, 300, 1000, 3000, 10000];
  const bases = [0, 1 / 3, 1 / 7, 123.456789, 0.1, 0.3, 10.000000001, 999.999999];
  let checked = 0;
  const failures = [];
  for (const rate of rates) {
    const period = 1000 / rate;
    const stream = createPowerAnalyzerStream({
      profile: EMK850_PROFILE,
      now: () => 0,
      sessionStartAt: 0,
      rateHz: rate,
      rawCapacity: 64,
      maxEvents: 64,
      classifySample: (input) => adapter.classifySample(input),
    });
    for (const base of bases) {
      for (let local = 0; local < Math.ceil(30000 / (rates.length * bases.length)); local += 1) {
        const k = (local * 37 + checked * 13) % 30003;
        stream.markDiscontinuity('pause', base);
        const t = base + k * period;
        const result = stream.ingestSamples('current', [100000], t);
        checked += 1;
        if (result.accepted.length !== 1
          || result.accepted[0].slot !== k
          || result.accepted[0].tMs !== t) {
          failures.push({
            rate,
            base,
            k,
            t,
            slot: result.accepted[0]?.slot,
            rejected: result.rejected[0],
          });
          if (failures.length >= 10) break;
        }
      }
      if (failures.length >= 10) break;
    }
    if (failures.length >= 10) break;
  }
  assert.equal(checked, 30000);
  assert.deepEqual(failures, []);
});

test('stream: nextDown rejects non-number inputs and keeps number monotonicity at exact boundaries', () => {
  const rejected = [null, undefined, '1', {}, [], true, false, 1n, Symbol('x'), () => 1];
  for (const value of rejected) {
    assert.throws(
      () => nextDown(value),
      (error) => error instanceof TypeError && /nextDown must be called with a number/.test(error.message),
      `nextDown(${String(value)}) must reject with TypeError`,
    );
  }
  assert.throws(() => nextDown(), TypeError, 'missing argument must reject');
  assert.throws(() => nextDown(new Number(1)), TypeError, 'boxed number is not a primitive number');

  // Normal number behavior: strictly decreasing across exact neighbors and
  // spot checks on 0, negative, and exact bracket/slot boundaries.
  assert.equal(nextDown(0), -Number.MIN_VALUE);
  assert.equal(nextDown(-0), -Number.MIN_VALUE);
  assert.equal(nextDown(Number.MIN_VALUE), 0);
  assert.equal(nextDown(-Number.MIN_VALUE), -2 * Number.MIN_VALUE);
  assert.equal(nextDown(1), 1 - Number.EPSILON / 2);
  assert.equal(nextDown(1 - Number.EPSILON / 2), 1 - Number.EPSILON);
  assert.equal(nextDown(2), 2 - Number.EPSILON);
  assert.equal(nextDown(-1), -1 - Number.EPSILON);
  assert.equal(nextDown(Number.MAX_VALUE), Number.MAX_VALUE - 2 ** 971);
  assert.equal(nextDown(Infinity), Number.MAX_VALUE);
  assert.equal(nextDown(-Infinity), -Infinity);
  assert.equal(Number.isNaN(nextDown(Number.NaN)), true);
  for (const value of [0, 1, -1, 0.1, 123.456789, 1.7e12, -987.654321]) {
    const below = nextDown(value);
    assert.ok(below < value, `${below} < ${value}`);
    assert.equal(nextDown(below) < below, true, `nextDown is strictly decreasing at ${value}`);
  }
});

test('stream: canonical boundaries and nextDown stay exact across rates and session origins', () => {
  assert.equal(nextDown(0), -Number.MIN_VALUE);
  assert.equal(nextDown(1), 1 - Number.EPSILON / 2);
  assert.equal(nextDown(1 + Number.EPSILON), 1);
  assert.equal(nextDown(Infinity), Number.MAX_VALUE);
  assert.equal(nextDown(-Infinity), -Infinity);
  assert.equal(Number.isNaN(nextDown(Number.NaN)), true);

  const rates = [1, 18, 300, 1000, 10000];
  const origins = [0, 123.456789, 1.7e12];
  const slots = [1, 9, 37, 137];
  const ingestAtBoundary = ({ startAt, rate, base, t }) => {
    const stream = createPowerAnalyzerStream({
      profile: EMK850_PROFILE,
      now: () => base,
      sessionStartAt: startAt,
      rateHz: rate,
      rawCapacity: 64,
      maxEvents: 64,
      classifySample: (input) => adapter.classifySample(input),
    });
    stream.markDiscontinuity('pause', base);
    return stream.ingestSamples('current', [100000], t);
  };

  for (const startAt of origins) {
    const base = startAt + 123.456789;
    for (const rate of rates) {
      const period = 1000 / rate;
      for (const k of slots) {
        const boundary = base + k * period;
        const onBoundary = ingestAtBoundary({ startAt, rate, base, t: boundary });
        assert.equal(onBoundary.accepted.length, 1, `boundary accepted startAt=${startAt} rate=${rate} k=${k}`);
        assert.equal(onBoundary.accepted[0].slot, k, `boundary slot startAt=${startAt} rate=${rate} k=${k}`);
        assert.ok(Number.isFinite(onBoundary.accepted[0].tMs));
        if (startAt === 0) assert.equal(onBoundary.accepted[0].tMs, boundary);

        const beforeBoundary = nextDown(boundary);
        assert.ok(beforeBoundary < boundary);
        const justBefore = ingestAtBoundary({ startAt, rate, base, t: beforeBoundary });
        assert.equal(justBefore.accepted.length, 1, `nextDown accepted startAt=${startAt} rate=${rate} k=${k}`);
        assert.equal(justBefore.accepted[0].slot, k - 1, `nextDown slot startAt=${startAt} rate=${rate} k=${k}`);
        assert.ok(Number.isFinite(justBefore.accepted[0].tMs));
      }
    }
  }

  // Sub-fixed-epsilon samples must stay in the previous slot. At startAt=1.7e12
  // the ULP (~2.44e-4 ms) is larger than half a 1e-9 slot even at 1 Hz, so that
  // sub-epsilon distance is not representable there; nextDown above covers that
  // origin while the representable counterexamples use the small origins.
  const counterexampleRates = [1, 18, 30, 100, 300, 1000, 10000];
  for (const startAt of [0, 123.456789]) {
    const base = startAt + 123.456789;
    for (const rate of counterexampleRates) {
      const period = 1000 / rate;
      const cases = [
        ['half-fixed-epsilon', base + (9 - 0.5e-9) * period],
        ['phase-8.999999999499998', base + 8.999999999499998 * period],
      ];
      for (const [label, t] of cases) {
        const result = ingestAtBoundary({ startAt, rate, base, t });
        assert.equal(result.accepted.length, 1, `${label} accepted startAt=${startAt} rate=${rate}`);
        assert.equal(result.accepted[0].slot, 8, `${label} slot startAt=${startAt} rate=${rate}`);
      }
    }
  }
});

test('stream: adjacent batches on exact and nextDown boundaries pair cleanly without duplicate gaps', () => {
  const rate = 18;
  const period = 1000 / rate;
  const base = 123.456789;
  const pairs = 24;
  const stream = createPowerAnalyzerStream({
    profile: EMK850_PROFILE,
    now: () => base,
    sessionStartAt: 0,
    rateHz: rate,
    rawCapacity: 128,
    maxEvents: 128,
    lateWindowSlots: 4,
    classifySample: (input) => adapter.classifySample(input),
  });
  stream.markDiscontinuity('pause', base);
  let expectedPowerSum = 0;
  for (let slot = 0; slot < pairs; slot += 1) {
    const voltageRaw = 960 + slot;
    const currentRaw = 100000 + slot * 100;
    // Voltage arrives exactly on this slot's canonical boundary; current
    // arrives one ULP before the next boundary and still belongs to this slot.
    const voltageResult = stream.ingestSamples('voltage', [voltageRaw], base + slot * period);
    const currentResult = stream.ingestSamples(
      'current', [currentRaw], nextDown(base + (slot + 1) * period),
    );
    assert.equal(voltageResult.accepted.length, 1, `voltage accepted slot ${slot}`);
    assert.equal(voltageResult.accepted[0].slot, slot, `voltage slot ${slot}`);
    assert.equal(currentResult.accepted.length, 1, `current accepted slot ${slot}`);
    assert.equal(currentResult.accepted[0].slot, slot, `current slot ${slot}`);
    expectedPowerSum += (voltageRaw * currentRaw) / (100 * 100000);
  }

  const gaps = stream.gaps();
  const missingGaps = gaps.filter((gap) => gap.kind === 'gap' && gap.reason === 'missing-samples');
  assert.equal(missingGaps.length, 0);
  const gapEvents = gaps.filter((gap) => gap.kind === 'gap');
  for (const gap of gapEvents) {
    assert.ok(gap.endMs > gap.startMs, `gap must not be a fragment: ${gap.startMs}..${gap.endMs}`);
    assert.ok(gap.durationMs > 0, `gap duration must be positive: ${gap.durationMs}`);
  }
  const gapKeys = gapEvents.map((gap) => `${gap.channel}:${gap.startMs}:${gap.endMs}`);
  assert.equal(new Set(gapKeys).size, gapKeys.length, 'gap ranges must not be duplicated');

  const toMs = Math.ceil((pairs * period) / 1000) * 1000;
  const bucketsResult = stream.readBuckets({ fromMs: 0, toMs, bucketMs: 1000 });
  assert.equal(bucketsResult.ok, true);
  const buckets = bucketsResult.value.buckets;
  const totalPaired = buckets.reduce((sum, bucket) => sum + bucket.pairedCount, 0);
  assert.equal(totalPaired, pairs);
  const totalPower = buckets.reduce((sum, bucket) => sum + (bucket.power?.sum ?? 0), 0);
  assert.ok(Math.abs(totalPower - expectedPowerSum) < 1e-9);
  for (const bucket of buckets) {
    if (bucket.pairedCount > 0) {
      assert.equal(bucket.power.count, bucket.pairedCount);
    }
    for (const gap of bucket.gaps.filter((entry) => entry.kind === 'gap')) {
      assert.ok(gap.endMs > gap.startMs, `bucket gap must not be a fragment: ${gap.startMs}..${gap.endMs}`);
    }
  }
  const bucketGapKeys = buckets.flatMap((bucket) => bucket.gaps
    .filter((entry) => entry.kind === 'gap')
    .map((entry) => `${bucket.index}:${entry.channel}:${entry.startMs}:${entry.endMs}`));
  assert.equal(new Set(bucketGapKeys).size, bucketGapKeys.length);
});

test('stream: samples with negative elapsed clamp to non-negative slots with finite canonical times', () => {
  const rate = 18;
  const period = 1000 / rate;
  const sessionStartAt = 1000;
  const anchor = 876.543211;
  const makeNegativeStream = () => {
    const stream = createPowerAnalyzerStream({
      profile: EMK850_PROFILE,
      now: () => anchor,
      sessionStartAt,
      rateHz: rate,
      rawCapacity: 64,
      maxEvents: 64,
      lateWindowSlots: 4,
      classifySample: (input) => adapter.classifySample(input),
    });
    stream.markDiscontinuity('pause', anchor);
    return stream;
  };
  const stream = makeNegativeStream();
  assert.ok(stream.elapsedOf(anchor) < 0);
  for (const at of [anchor, nextDown(anchor), anchor - 10 * period]) {
    const fresh = makeNegativeStream();
    const result = fresh.ingestSamples('current', [100000], at);
    assert.equal(result.accepted.length, 1, `negative elapsed accepted at ${at}`);
    assert.equal(result.accepted[0].slot, 0);
    assert.ok(result.accepted[0].slot >= 0);
    assert.ok(Number.isFinite(result.accepted[0].tMs));
    assert.equal(result.accepted[0].tMs, anchor - sessionStartAt);
  }
  const first = stream.ingestSamples('current', [100000], anchor);
  const next = stream.ingestSamples('current', [110000], anchor + 1.5 * period);
  assert.equal(first.accepted.length, 1);
  assert.equal(first.accepted[0].slot, 0);
  assert.equal(next.accepted.length, 1);
  assert.equal(next.accepted[0].slot, 1);
  assert.ok(Number.isFinite(next.accepted[0].tMs));
  assert.equal(next.accepted[0].tMs, anchor - sessionStartAt + period);
});

test('stream: retained occupied index stays bounded and consistent with its order list across prune cycles', () => {
  const profile = {
    ...EMK850_PROFILE,
    limits: { ...EMK850_PROFILE.limits, maxPendingFrames: 1 },
  };
  const maxPendingSamples = 1 * EMK850_PROFILE.framing.maxSamplesPerFrame;
  const lateWindowSlots = 2;
  const batchLength = 4;
  const period = 1000 / 1000;
  let mono = 0;
  const stream = createPowerAnalyzerStream({
    profile,
    now: () => mono,
    sessionStartAt: 0,
    rateHz: 1000,
    lateWindowSlots,
    rawCapacity: 65536,
    maxEvents: 64,
    classifySample: (input) => adapter.classifySample(input),
  });
  const batchCount = 300;
  const samplesTotal = batchCount * batchLength;
  const bound = maxPendingSamples + lateWindowSlots + 2 * batchLength;
  const checkpoints = [];
  for (let batch = 0; batch < batchCount; batch += 1) {
    const startSlot = batch * batchLength;
    const at = (startSlot + batchLength - 1 + 0.25) * period;
    mono = at;
    const raws = Array.from({ length: batchLength }, (_, index) => 100000 + index);
    const result = stream.ingestSamples('current', raws, at);
    assert.equal(result.accepted.length, batchLength, `batch ${batch}`);
    if ((batch + 1) % 50 === 0) {
      const stats = stream.stats();
      checkpoints.push({
        batch: batch + 1,
        retained: stats.retainedOccupiedCount,
        retainedOrder: stats.retainedOccupiedOrderCount,
      });
      assert.ok(
        stats.retainedOccupiedCount <= bound,
        `retained occupied slots must stay bounded: ${stats.retainedOccupiedCount} > ${bound} at batch ${batch + 1}`,
      );
      assert.equal(
        stats.retainedOccupiedCount,
        stats.retainedOccupiedOrderCount,
        `occupied map and order must expire together at batch ${batch + 1}`,
      );
    }
  }
  assert.ok(samplesTotal > bound * 10);
  assert.equal(checkpoints.length, 6);
  for (const checkpoint of checkpoints.slice(1)) {
    assert.ok(checkpoint.retained <= bound);
    assert.ok(checkpoint.retained >= maxPendingSamples);
  }
  assert.equal(checkpoints[checkpoints.length - 1].retained, checkpoints[checkpoints.length - 2].retained);
});
