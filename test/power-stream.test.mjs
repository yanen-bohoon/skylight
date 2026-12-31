import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMK850_PROFILE, createEmk850Adapter } from '../host/power-emk850-adapter.js';
import { createPowerAnalyzerStream } from '../host/power-analyzer-stream.js';
import { createPowerEventRing } from '../host/power-event-ring.js';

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
