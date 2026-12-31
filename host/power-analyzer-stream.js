/**
 * Generic bounded power-analyzer sample stream: monotonic timeline, raw ring,
 * bounded pending buffers, filtered/gap accounting and on-demand bucketing.
 *
 * It is protocol-agnostic: no sync bytes, no frame ids, no fixed point count
 * and no profile ratios are hardcoded here. Profiles inject channel metadata,
 * limits and an optional `classifySample` predicate through options.
 */

import {
  POWER_ERROR_CODES,
  POWER_FILTER_REASONS,
  POWER_LIMITS,
  computePowerMw,
  powerError,
  scaledNumber,
} from './power-contract.js';

const DEFAULT_MONOTONIC = (() => {
  let counter = 0;
  return () => {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
    counter += 1;
    return counter;
  };
})();

export const POWER_BUCKET_RESERVED_IDS = Object.freeze([
  'index', 'startMs', 'endMs', 'widthMs', 'power', 'first', 'last',
  'sampleCount', 'pairedCount', 'gaps', 'filtered',
]);

const RESERVED_BUCKET_ID_SET = new Set(POWER_BUCKET_RESERVED_IDS);

/** Reject profile channel ids that would overwrite reserved bucket fields. */
export function validatePowerProfileChannels(profile) {
  const channels = Array.isArray(profile?.channels) ? profile.channels : [];
  for (const channel of channels) {
    if (channel === null || typeof channel !== 'object') continue;
    if (typeof channel.id === 'string' && RESERVED_BUCKET_ID_SET.has(channel.id)) {
      throw new TypeError(`power profile channel id ${channel.id} conflicts with a reserved bucket field`);
    }
  }
}

function normalizeChannelConfig(profile) {
  validatePowerProfileChannels(profile);
  const channels = Array.isArray(profile?.channels) ? profile.channels : [];
  const map = new Map();
  for (const channel of channels) {
    if (channel === null || typeof channel !== 'object') continue;
    if (typeof channel.id !== 'string' || channel.id === '') continue;
    if (!Number.isSafeInteger(channel.scale) || channel.scale <= 0) continue;
    map.set(channel.id, Object.freeze({
      id: channel.id,
      role: typeof channel.role === 'string' ? channel.role : 'primary',
      unit: typeof channel.unit === 'string' ? channel.unit : '',
      scale: channel.scale,
      decimals: Number.isInteger(channel.decimals) ? channel.decimals : 3,
    }));
  }
  return map;
}

/**
 * Create a bounded stream for one analyzer session/profile.
 *
 * @param {{
 *   profile: object,
 *   now?: () => number,
 *   sessionStartAt?: number,
 *   rateHz?: number,
 *   rawCapacity?: number,
 *   maxEvents?: number,
 *   classifySample?: (input: {channel: string, raw: number, profile: object}) => string | null,
 * }} options
 */
export function createPowerAnalyzerStream({
  profile,
  now = DEFAULT_MONOTONIC,
  sessionStartAt = undefined,
  rateHz = undefined,
  rawCapacity = undefined,
  maxEvents = undefined,
  classifySample = null,
} = {}) {
  if (profile === null || typeof profile !== 'object') throw new TypeError('stream requires a profile');
  const channels = normalizeChannelConfig(profile);
  const defaultChannel = channels.keys().next().value ?? null;
  const primaryChannel = [...channels.values()].find((meta) => meta.role === 'primary')?.id ?? defaultChannel;
  const secondaryChannel = [...channels.values()].find((meta) => meta.role === 'secondary')?.id
    ?? [...channels.keys()].find((id) => id !== primaryChannel)
    ?? null;
  const configuredPair = Array.isArray(profile.power?.from) && profile.power.from.length >= 2
    ? profile.power.from.slice(0, 2)
    : [secondaryChannel, primaryChannel];
  const powerPair = [configuredPair[0] ?? null, configuredPair[1] ?? null];
  const powerUnit = typeof profile.power?.unit === 'string' && profile.power.unit !== ''
    ? profile.power.unit
    : (() => {
      const first = channels.get(powerPair[0]);
      const second = channels.get(powerPair[1]);
      if (first === undefined || second === undefined) return '';
      return `${first.unit}*${second.unit}`;
    })();
  const filterReasons = [...new Set([...POWER_FILTER_REASONS, ...(Array.isArray(profile.filterReasons) ? profile.filterReasons : [])])];
  const FILTER_SET = new Set(filterReasons);
  const limits = profile.limits ?? {};
  const capacityBound = Math.min(
    Number.isInteger(rawCapacity) && rawCapacity > 0 ? rawCapacity : (limits.maxRawSamples ?? POWER_LIMITS.maxRawSamples),
    POWER_LIMITS.maxRawSamples,
  );
  const eventsBound = Math.min(
    Number.isInteger(maxEvents) && maxEvents > 0 ? maxEvents : (limits.maxEvents ?? POWER_LIMITS.maxEvents),
    POWER_LIMITS.maxEvents,
  );
  const maxPendingSamples = Math.min(
    Number.isInteger(limits.maxPendingFrames) && limits.maxPendingFrames > 0
      ? limits.maxPendingFrames * (profile.framing?.maxSamplesPerFrame ?? 1)
      : POWER_LIMITS.maxPendingFrames,
    4096,
  );

  const startAt = Number.isFinite(sessionStartAt) ? sessionStartAt : now();
  const profileRate = profile.safety?.rateHz;
  const profileDefaultRate = Number.isInteger(profileRate?.default)
    ? profileRate.default
    : (Number.isInteger(profileRate?.min) ? profileRate.min : 1);
  let rate = Number.isInteger(rateHz) && rateHz > 0 ? rateHz : profileDefaultRate;
  let periodMs = 1000 / rate;
  let epoch = 0;
  let epochAnchorAt = startAt;
  let epochElapsedBase = 0;
  let paused = false;
  let nextSeq = 0;
  let lastGlobalTMs = -Infinity;
  let overwritten = 0;
  const lastSlotByChannel = new Map();
  const lastTByChannel = new Map();

  // Raw ring: fixed-size circular buffer of validated pre-bucket samples.
  const rawRing = new Array(capacityBound);
  let rawHead = 0;
  let rawSize = 0;
  let rawOldestSeq = null;
  let rawNewestSeq = null;

  // Bounded gap/filter/discontinuity fact ring (for bucket audit).
  const gapRing = new Array(eventsBound);
  let gapHead = 0;
  let gapSize = 0;
  let gapDropped = 0;
  let gapSeq = 0;

  const filteredCounts = Object.fromEntries(filterReasons.map((reason) => [reason, 0]));
  const filteredEventsDropped = { count: 0 };

  function elapsedOf(at) {
    return (Number.isFinite(at) ? at : now()) - startAt;
  }

  function pushGap(entry) {
    const item = { seq: ++gapSeq, ...entry };
    if (gapSize < eventsBound) {
      gapRing[(gapHead + gapSize) % eventsBound] = item;
      gapSize += 1;
    } else {
      gapRing[gapHead] = item;
      gapHead = (gapHead + 1) % eventsBound;
      gapDropped += 1;
      if (entry.kind === 'filter') filteredEventsDropped.count += 1;
    }
    return item;
  }

  function noteFilter(reason, { atMs = elapsedOf(now()), count = 1, channel = null } = {}) {
    const normalized = FILTER_SET.has(reason) ? reason : 'dirty-packet';
    if (!Number.isFinite(atMs)) return null;
    filteredCounts[normalized] = (filteredCounts[normalized] ?? 0) + count;
    return pushGap({
      kind: 'filter',
      reason: normalized,
      atMs,
      startMs: atMs,
      endMs: atMs + periodMs,
      durationMs: periodMs,
      count,
      ...(channel === null ? {} : { channel }),
    });
  }

  function markDiscontinuity(reason, at = now(), { resetEpoch = true } = {}) {
    const atActual = Number.isFinite(at) ? at : now();
    const atMs = elapsedOf(atActual);
    const startMs = Number.isFinite(lastGlobalTMs) ? Math.max(lastGlobalTMs, atMs) : atMs;
    const event = pushGap({
      kind: 'discontinuity',
      reason: typeof reason === 'string' && reason !== '' ? reason : 'discontinuity',
      atMs,
      startMs,
      endMs: atMs,
      durationMs: Math.max(0, atMs - startMs),
    });
    if (resetEpoch) {
      epoch += 1;
      epochAnchorAt = atActual;
      epochElapsedBase = atMs;
      lastSlotByChannel.clear();
      lastTByChannel.clear();
      lastGlobalTMs = atMs;
    }
    return event;
  }

  function classify(channel, raw, config) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || Number.isNaN(raw)) return 'nan';
    if (typeof classifySample === 'function') {
      const verdict = classifySample({ channel, raw, profile });
      return typeof verdict === 'string' && verdict !== '' ? verdict : null;
    }
    if (!Number.isSafeInteger(raw)) return 'overflow';
    if (raw < 0) return 'negative-value';
    const meta = channels.get(channel) ?? config;
    if (meta === undefined) return 'bad-type';
    return null;
  }

  function appendRaw(sample) {
    if (rawSize === capacityBound) {
      const evicted = rawRing[rawHead];
      if (evicted !== undefined && evicted !== null) overwritten += 1;
      rawRing[rawHead] = sample;
      rawHead = (rawHead + 1) % capacityBound;
      if (evicted !== null && evicted !== undefined) rawOldestSeq = null;
    } else {
      rawRing[(rawHead + rawSize) % capacityBound] = sample;
      rawSize += 1;
    }
    rawNewestSeq = sample.seq;
    // Recompute oldest retained seq lazily from the ring head.
    const oldest = rawRing[rawHead];
    rawOldestSeq = oldest === null || oldest === undefined ? sample.seq : oldest.seq;
  }

  function slotRangeFor(channel, count, atActual) {
    const elapsed = elapsedOf(atActual);
    const currentSlot = Math.max(0, Math.floor((elapsed - epochElapsedBase) / periodMs));
    const previous = lastSlotByChannel.has(channel) ? lastSlotByChannel.get(channel) : -1;
    const desiredStart = Math.max(0, currentSlot - (count - 1));
    const start = Math.max(desiredStart, previous + 1);
    return { start, previous, elapsed, currentSlot };
  }

  /**
   * Ingest a decoded batch of samples for one channel.
   * Returns accepted raw samples and structured rejections; the bounded ring
   * never grows past its hard capacity.
   */
  function ingestSamples(channel, rawSamples, at = now()) {
    // Telemetry is paused: unexpected/stale bytes are not ingested into the
    // active epoch until resume establishes a new discontinuity anchor.
    if (paused) return { accepted: [], rejected: [] };
    const config = channels.get(channel);
    if (config === undefined) {
      const reason = 'bad-type';
      noteFilter(reason, { atMs: elapsedOf(at), channel });
      return { accepted: [], rejected: [{ index: 0, reason }] };
    }
    const list = Array.isArray(rawSamples) ? rawSamples : [];
    if (list.length === 0) return { accepted: [], rejected: [] };
    const atActual = Number.isFinite(at) ? at : now();
    const elapsed = elapsedOf(atActual);
    const accepted = [];
    const rejected = [];
    // Filter each value first; only a bounded number per batch is expanded.
    const valid = [];
    for (let index = 0; index < list.length && index < maxPendingSamples; index += 1) {
      const reason = classify(channel, list[index], config);
      if (reason !== null) {
        noteFilter(FILTER_SET.has(reason) ? reason : 'dirty-packet', { atMs: elapsed, channel });
        rejected.push({ index, reason });
      } else {
        valid.push({ index, raw: list[index] });
      }
    }
    if (list.length > maxPendingSamples) {
      for (let index = maxPendingSamples; index < list.length; index += 1) {
        noteFilter('overflow', { atMs: elapsed, channel });
        rejected.push({ index, reason: 'overflow' });
      }
    }
    if (valid.length === 0) return { accepted, rejected };

    const { start, previous } = slotRangeFor(channel, valid.length, atActual);
    if (previous >= 0) {
      const previousT = lastTByChannel.get(channel);
      if (Number.isFinite(previousT) && previousT >= 0) {
        const firstTMs = epochElapsedBase + start * periodMs;
        if (firstTMs - previousT > periodMs * 1.5) {
          pushGap({
            kind: 'gap',
            reason: 'missing-samples',
            atMs: firstTMs,
            startMs: previousT + periodMs,
            endMs: firstTMs,
            durationMs: Math.max(0, firstTMs - previousT - periodMs),
            channel,
          });
        }
      }
    }
    for (let offset = 0; offset < valid.length; offset += 1) {
      const slot = start + offset;
      const tMs = Math.max(
        Number.isFinite(lastGlobalTMs) ? lastGlobalTMs : 0,
        epochElapsedBase + slot * periodMs,
      );
      const seq = ++nextSeq;
      const sample = Object.freeze({
        seq,
        tMs,
        epoch,
        slot,
        alignKey: `${epoch}:${slot}`,
        channel,
        raw: valid[offset].raw,
        scale: config.scale,
        unit: config.unit,
        value: scaledNumber(valid[offset].raw, config.scale),
      });
      appendRaw(sample);
      accepted.push(sample);
      lastSlotByChannel.set(channel, slot);
      lastTByChannel.set(channel, tMs);
      lastGlobalTMs = tMs;
    }
    return { accepted, rejected };
  }

  function ingest(channel, raw, at = now()) {
    const result = ingestSamples(channel, [raw], at);
    return result.accepted.length > 0
      ? { accepted: true, sample: result.accepted[0] }
      : { accepted: false, reason: result.rejected[0]?.reason ?? 'dirty-packet' };
  }

  function setRate(nextRate, at = now()) {
    const range = profile.safety?.rateHz;
    if (range === null || typeof range !== 'object'
      || !Number.isSafeInteger(range.min) || !Number.isSafeInteger(range.max) || range.max < range.min) {
      return powerError(POWER_ERROR_CODES.UNSUPPORTED, 'profile does not declare a sample rate range', {
        reason: 'rate-unsupported',
      });
    }
    if (!Number.isInteger(nextRate) || nextRate < range.min || nextRate > range.max) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `rateHz must be an integer ${range.min}..${range.max}`, {
        reason: 'rate-out-of-range',
        min: range.min,
        max: range.max,
      });
    }
    markDiscontinuity('rate-change', at, { resetEpoch: true });
    rate = nextRate;
    periodMs = 1000 / rate;
    return { ok: true, rateHz: rate };
  }

  function pause(at = now()) {
    if (paused) return { ok: true, alreadyPaused: true };
    paused = true;
    markDiscontinuity('pause', at, { resetEpoch: true });
    return { ok: true, paused: true };
  }

  function resume(at = now()) {
    if (!paused) return { ok: true, alreadyRunning: true };
    paused = false;
    markDiscontinuity('resume', at, { resetEpoch: true });
    return { ok: true, paused: false };
  }

  function validSampleList(fromMs, toMs) {
    const list = [];
    for (let index = 0; index < rawSize; index += 1) {
      const sample = rawRing[(rawHead + index) % capacityBound];
      if (sample === null || sample === undefined) continue;
      if (fromMs !== undefined && sample.tMs < fromMs) continue;
      if (toMs !== undefined && sample.tMs >= toMs) continue;
      list.push(sample);
    }
    return list;
  }

  function readRaw({ afterSeq = undefined, fromMs = undefined, toMs = undefined, limit = undefined } = {}) {
    const maxWindow = POWER_LIMITS.maxRawWindow;
    const window = limit === undefined ? POWER_LIMITS.defaultRawWindow : limit;
    if (!Number.isInteger(window) || window < 1 || window > maxWindow) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `raw limit must be an integer 1..${maxWindow}`, {
        reason: 'raw-limit-out-of-range',
      });
    }
    if (fromMs !== undefined && (typeof fromMs !== 'number' || !Number.isFinite(fromMs) || fromMs < 0)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'fromMs must be a non-negative finite number');
    }
    if (toMs !== undefined && (typeof toMs !== 'number' || !Number.isFinite(toMs) || toMs < 0)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'toMs must be a non-negative finite number');
    }
    if (fromMs !== undefined && toMs !== undefined && toMs < fromMs) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'toMs must be >= fromMs');
    }
    if (afterSeq !== undefined && (!Number.isInteger(afterSeq) || afterSeq < 0)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'afterSeq must be a non-negative integer');
    }
    if (afterSeq !== undefined && rawOldestSeq !== null && afterSeq < rawOldestSeq - 1) {
      return powerError(POWER_ERROR_CODES.CURSOR_EXPIRED, 'raw cursor is older than retained samples', {
        reason: 'cursor-expired',
        cursor: afterSeq,
        oldestSeq: rawOldestSeq,
        newestSeq: rawNewestSeq,
      });
    }
    const filtered = validSampleList(fromMs, toMs)
      .filter((sample) => afterSeq === undefined || sample.seq > afterSeq)
      .slice(0, window);
    const lastSeq = filtered.length > 0
      ? filtered[filtered.length - 1].seq
      : (afterSeq ?? rawNewestSeq ?? 0);
    return {
      ok: true,
      value: {
        samples: filtered.map((sample) => ({ ...sample })),
        nextCursor: lastSeq,
        cursor: lastSeq,
        nextSeq: lastSeq + 1,
        limit: window,
        oldestSeq: rawOldestSeq,
        newestSeq: rawNewestSeq,
        overwritten,
        dropped: overwritten > 0 && afterSeq !== undefined ? Math.max(0, (rawOldestSeq ?? 1) - 1 - afterSeq) : 0,
        filtered: { ...filteredCounts },
      },
    };
  }

  function attachEventsToBuckets(bucketsByIndex, fromMs, toMs) {
    const events = [];
    for (let index = 0; index < gapSize; index += 1) {
      const event = gapRing[(gapHead + index) % eventsBound];
      if (event === null || event === undefined) continue;
      events.push(event);
    }
    for (const event of events) {
      const eventStart = Number.isFinite(event.startMs) ? event.startMs : event.atMs;
      const eventEndValue = Number.isFinite(event.endMs) ? event.endMs : eventStart;
      const eventEnd = Math.max(eventStart, eventEndValue);
      if (eventStart >= toMs || eventEnd < fromMs) continue;
      const firstIndex = Math.floor(Math.max(eventStart, fromMs) / bucketWidth);
      const lastPos = Math.min(
        Math.max(eventEnd - 1e-9, eventStart),
        toMs - 1e-9,
      );
      const lastIndex = Math.floor(lastPos / bucketWidth);
      const startBucketIndex = Math.floor(Math.min(Math.max(eventStart, fromMs), toMs - 1e-9) / bucketWidth);
      for (let bucketIndex = firstIndex; bucketIndex <= lastIndex; bucketIndex += 1) {
        let bucket = bucketsByIndex.get(bucketIndex);
        if (bucket === undefined) {
          bucket = emptyBucket(bucketIndex);
          bucketsByIndex.set(bucketIndex, bucket);
        }
        const clipStart = Math.max(eventStart, bucket.startMs);
        const clipEnd = Math.min(eventEnd, bucket.endMs);
        const safeStart = Math.min(Math.max(clipStart, bucket.startMs), bucket.endMs);
        const safeEnd = Math.max(safeStart, Math.min(clipEnd, bucket.endMs));
        const attributedCount = event.kind === 'filter' && bucketIndex === startBucketIndex
          ? (event.count ?? 1)
          : undefined;
        const gap = {
          kind: event.kind,
          reason: event.reason,
          startMs: safeStart,
          endMs: safeEnd,
          durationMs: Math.max(0, safeEnd - safeStart),
          ...(attributedCount === undefined ? {} : { count: attributedCount }),
          ...(event.channel === undefined ? {} : { channel: event.channel }),
        };
        bucket.gaps.push(gap);
        if (attributedCount !== undefined) {
          bucket.filtered[event.reason] = (bucket.filtered[event.reason] ?? 0) + attributedCount;
        }
      }
    }
  }

  let bucketWidth = POWER_LIMITS.defaultBucketWidthMs;
  const emptyChannelStats = Object.fromEntries([...channels.keys()].map((id) => [id, null]));

  function emptyBucket(index) {
    return {
      index,
      startMs: index * bucketWidth,
      endMs: (index + 1) * bucketWidth,
      widthMs: bucketWidth,
      ...emptyChannelStats,
      power: null,
      first: null,
      last: null,
      sampleCount: 0,
      pairedCount: 0,
      gaps: [],
      filtered: {},
    };
  }

  function channelStatAccumulator(meta) {
    return {
      count: 0,
      minRaw: Infinity,
      maxRaw: -Infinity,
      sumRaw: 0,
      unit: meta.unit,
      scale: meta.scale,
    };
  }

  function finalizeStat(acc) {
    if (acc === null || acc.count === 0) return null;
    const scale = acc.scale;
    const sumRaw = acc.sumRaw;
    return {
      min: acc.minRaw / scale,
      max: acc.maxRaw / scale,
      avg: sumRaw / (scale * acc.count),
      sum: sumRaw / scale,
      count: acc.count,
      unit: acc.unit,
      scale,
      raw: { min: acc.minRaw, max: acc.maxRaw, sum: sumRaw },
    };
  }

  function snapshotSuffix(meta) {
    if (meta.unit === 'V') return 'V';
    if (meta.unit === 'mA') return 'Ma';
    return meta.unit;
  }

  function powerSnapshotSuffix(unit) {
    if (unit === 'mW') return 'Mw';
    if (unit === 'kW') return 'Kw';
    return unit;
  }

  function readBuckets({ fromMs = undefined, toMs = undefined, bucketMs = undefined, limit = undefined } = {}) {
    const widthInput = bucketMs === undefined ? POWER_LIMITS.defaultBucketWidthMs : bucketMs;
    const maxWidth = Math.min(
      POWER_LIMITS.maxBucketWidthMs,
      profile.limits?.maxBucketWidthMs ?? POWER_LIMITS.maxBucketWidthMs,
    );
    if (!Number.isInteger(widthInput) || widthInput < 1 || widthInput > maxWidth) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `bucketMs must be an integer 1..${maxWidth}`, {
        reason: 'bucket-width-out-of-range',
        maxBucketWidthMs: maxWidth,
      });
    }
    bucketWidth = widthInput;
    if (fromMs !== undefined && (typeof fromMs !== 'number' || !Number.isFinite(fromMs) || fromMs < 0)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'fromMs must be a non-negative finite number');
    }
    if (toMs !== undefined && (typeof toMs !== 'number' || !Number.isFinite(toMs) || toMs < 0)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'toMs must be a non-negative finite number');
    }
    if (fromMs !== undefined && toMs !== undefined && toMs < fromMs) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'toMs must be >= fromMs');
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > POWER_LIMITS.maxBuckets)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `limit must be an integer 1..${POWER_LIMITS.maxBuckets}`, {
        reason: 'bucket-limit-out-of-range',
      });
    }

    // Effective query range: explicit range or the retained timeline extent.
    let effectiveFrom = fromMs;
    let effectiveTo = toMs;
    const retained = validSampleList(undefined, undefined);
    if (effectiveFrom === undefined) {
      effectiveFrom = retained.length > 0 ? Math.floor(retained[0].tMs / widthInput) * widthInput : 0;
    } else {
      effectiveFrom = Math.floor(effectiveFrom / widthInput) * widthInput;
    }
    if (effectiveTo === undefined) {
      effectiveTo = retained.length > 0
        ? Math.floor(retained[retained.length - 1].tMs / widthInput) * widthInput + widthInput
        : effectiveFrom + widthInput;
    } else {
      effectiveTo = Math.ceil(effectiveTo / widthInput) * widthInput;
      if (effectiveTo <= effectiveFrom) effectiveTo = effectiveFrom + widthInput;
    }
    const bucketCount = Math.max(0, Math.ceil((effectiveTo - effectiveFrom) / widthInput));
    if (bucketCount > POWER_LIMITS.maxBuckets) {
      return powerError(
        POWER_ERROR_CODES.INVALID_ARGUMENT,
        `requested range would create ${bucketCount} buckets (max ${POWER_LIMITS.maxBuckets}); increase bucketMs or narrow the range`,
        { reason: 'too-many-buckets', bucketCount, maxBuckets: POWER_LIMITS.maxBuckets },
      );
    }

    const bucketsByIndex = new Map();
    const bucketFor = (index) => {
      let bucket = bucketsByIndex.get(index);
      if (bucket === undefined) {
        bucket = emptyBucket(index);
        bucketsByIndex.set(index, bucket);
      }
      return bucket;
    };
    const firstBucketIndex = Math.floor(effectiveFrom / widthInput);
    for (let offset = 0; offset < bucketCount; offset += 1) bucketFor(firstBucketIndex + offset);

    // Group samples by bucket/alignKey; both maps are bounded by retained samples.
    const slotsByBucket = new Map();
    for (const sample of retained) {
      if (sample.tMs < effectiveFrom || sample.tMs >= effectiveTo) continue;
      const index = Math.floor(sample.tMs / widthInput);
      const bucket = bucketFor(index);
      bucket.sampleCount += 1;
      let slots = slotsByBucket.get(index);
      if (slots === undefined) {
        slots = new Map();
        slotsByBucket.set(index, slots);
      }
      let slot = slots.get(sample.alignKey);
      if (slot === undefined) {
        slot = { tMs: sample.tMs, seq: sample.seq, channels: {} };
        slots.set(sample.alignKey, slot);
      }
      slot.channels[sample.channel] = sample;
      if (sample.seq < slot.seq) slot.seq = sample.seq;
      if (sample.tMs < slot.tMs) slot.tMs = sample.tMs;
    }

    for (const [index, bucket] of bucketsByIndex) {
      const slots = slotsByBucket.get(index);
      if (slots === undefined) continue;
      const acc = new Map();
      const powerAcc = {
        minNum: null,
        maxNum: null,
        sumNum: 0n,
        denominator: null,
        count: 0,
        unit: powerUnit,
      };
      const snapshots = [];
      for (const slot of [...slots.values()].sort((left, right) => (left.tMs - right.tMs) || (left.seq - right.seq))) {
        const snapshot = { seq: slot.seq, tMs: slot.tMs };
        for (const [channelId, sample] of Object.entries(slot.channels)) {
          const meta = channels.get(channelId);
          if (meta === undefined) continue;
          let accumulator = acc.get(channelId);
          if (accumulator === undefined) {
            accumulator = channelStatAccumulator(meta);
            acc.set(channelId, accumulator);
          }
          const value = scaledNumber(sample.raw, sample.scale);
          if (value === null) continue;
          accumulator.minRaw = Math.min(accumulator.minRaw, sample.raw);
          accumulator.maxRaw = Math.max(accumulator.maxRaw, sample.raw);
          accumulator.sumRaw += sample.raw;
          accumulator.count += 1;
          snapshot[`${channelId}Raw`] = sample.raw;
          snapshot[`${channelId}Value`] = value;
          snapshot[`${channelId}${snapshotSuffix(meta)}`] = value;
        }
        const pairA = powerPair[0] === null ? null : (slot.channels[powerPair[0]] ?? null);
        const pairB = powerPair[1] === null ? null : (slot.channels[powerPair[1]] ?? null);
        if (pairA !== null && pairB !== null) {
          const power = computePowerMw({
            voltageRaw: pairA.raw,
            voltageScale: pairA.scale,
            currentRaw: pairB.raw,
            currentScale: pairB.scale,
          });
          if (power.ok === true) {
            powerAcc.count += 1;
            powerAcc.sumNum += power.numerator;
            powerAcc.denominator = power.denominator;
            if (powerAcc.minNum === null || power.numerator < powerAcc.minNum) powerAcc.minNum = power.numerator;
            if (powerAcc.maxNum === null || power.numerator > powerAcc.maxNum) powerAcc.maxNum = power.numerator;
            snapshot[`power${powerSnapshotSuffix(powerUnit) || 'Value'}`] = power.mw;
            snapshot.powerUnit = powerUnit;
            bucket.pairedCount += 1;
          } else {
            bucket.filtered[power.reason] = (bucket.filtered[power.reason] ?? 0) + 1;
            bucket.gaps.push({
              kind: 'filter',
              reason: power.reason,
              startMs: slot.tMs,
              endMs: slot.tMs,
              durationMs: 0,
              count: 1,
            });
          }
        }
        snapshots.push(snapshot);
      }
      for (const [channelId, accumulator] of acc) {
        const stat = finalizeStat(accumulator);
        if (stat !== null) bucket[channelId] = stat;
      }
      if (powerAcc.count > 0 && powerAcc.denominator !== null) {
        const denominator = powerAcc.denominator;
        bucket.power = {
          min: Number(powerAcc.minNum) / Number(denominator),
          max: Number(powerAcc.maxNum) / Number(denominator),
          avg: Number(powerAcc.sumNum) / (Number(denominator) * powerAcc.count),
          sum: Number(powerAcc.sumNum) / Number(denominator),
          count: powerAcc.count,
          unit: powerAcc.unit,
        };
      }
      bucket.first = snapshots.length > 0 ? snapshots[0] : null;
      bucket.last = snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
    }

    attachEventsToBuckets(bucketsByIndex, effectiveFrom, effectiveTo);
    let buckets = [...bucketsByIndex.values()].sort((left, right) => left.startMs - right.startMs);
    if (limit !== undefined) buckets = buckets.slice(0, limit);

    return {
      ok: true,
      value: {
        buckets,
        meta: {
          fromMs: effectiveFrom,
          toMs: effectiveTo,
          bucketMs: widthInput,
          rateHz: rate,
          periodMs,
          channels: [...channels.values()].map((meta) => ({ ...meta })),
          primaryChannel,
          secondaryChannel,
          powerPair,
          powerUnit,
          filtered: { ...filteredCounts },
          gapDropped,
          rawOldestSeq,
          rawNewestSeq,
          overwritten,
          epochs: epoch + 1,
        },
      },
    };
  }

  function stats() {
    return {
      rateHz: rate,
      periodMs,
      epoch,
      paused,
      rawSize,
      rawCapacity: capacityBound,
      rawOldestSeq,
      rawNewestSeq,
      overwritten,
      filtered: { ...filteredCounts },
      gapCount: gapSize,
      gapDropped,
      filteredEventsDropped: filteredEventsDropped.count,
      nextSeq,
      lastTMs: Number.isFinite(lastGlobalTMs) ? lastGlobalTMs : null,
    };
  }

  function gaps() {
    const list = [];
    for (let index = 0; index < gapSize; index += 1) {
      const item = gapRing[(gapHead + index) % eventsBound];
      if (item !== null && item !== undefined) list.push({ ...item });
    }
    return list;
  }

  return {
    id: profile.id ?? null,
    profile,
    channels,
    now,
    elapsedOf,
    ingest,
    ingestSamples,
    noteFilter,
    markDiscontinuity,
    setRate,
    pause,
    resume,
    readRaw,
    readBuckets,
    stats,
    gaps,
    get rateHz() { return rate; },
    get paused() { return paused; },
    get rawCapacity() { return capacityBound; },
  };
}
