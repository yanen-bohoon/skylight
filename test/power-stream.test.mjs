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
  assert.equal(kept.value.nextCursor, 4);
  assert.equal(kept.value.dropped, 1);
  const rest = ring.read({ cursor: kept.value.cursor, limit: 10 });
  assert.deepEqual(rest.value.events.map((event) => event.type), ['d']);
  const empty = ring.read({ cursor: rest.value.cursor });
  assert.deepEqual(empty.value.events, []);
  assert.equal(ring.read({ cursor: -1 }).ok, false);
  assert.equal(ring.read({ cursor: 5, limit: 513 }).ok, false);
});
