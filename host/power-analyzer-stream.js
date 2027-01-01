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

/** Stream-level rejection reasons that are not codec/profile filter reasons. */
const STREAM_FILTER_REASONS = Object.freeze(['late-sample']);
// How many already-consumed canonical slots a late batch may trail before it
// is rejected outright (bounded reordering tolerance; can be overridden by
// options.lateWindowSlots or profile.limits.lateWindowSlots).
const DEFAULT_LATE_WINDOW_SLOTS = 2;
const MAX_LATE_WINDOW_SLOTS = 4096;

const RESERVED_BUCKET_ID_SET = new Set(POWER_BUCKET_RESERVED_IDS);
const NEXT_DOWN_VIEW = new DataView(new ArrayBuffer(8));

/**
 * Exact IEEE-754 double predecessor: the largest representable number strictly
 * below `value`. Non-finite inputs are handled per IEEE-754 (nextDown(+Inf) is
 * Number.MAX_VALUE, NaN and -Infinity are returned unchanged). Non-number
 * inputs are rejected explicitly instead of being coerced.
 */
export function nextDown(value) {
  if (typeof value !== 'number') {
    throw new TypeError(`nextDown must be called with a number, received ${value === null ? 'null' : typeof value}`);
  }
  if (Number.isNaN(value) || value === -Infinity) return value;
  if (value === Infinity) return Number.MAX_VALUE;
  if (value === 0) return -Number.MIN_VALUE;
  NEXT_DOWN_VIEW.setFloat64(0, value, false);
  const bits = NEXT_DOWN_VIEW.getBigUint64(0, false);
  NEXT_DOWN_VIEW.setBigUint64(0, value > 0 ? bits - 1n : bits + 1n, false);
  return NEXT_DOWN_VIEW.getFloat64(0, false);
}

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
 *   lateWindowSlots?: number,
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
  lateWindowSlots = undefined,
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
  const filterReasons = [...new Set([
    ...POWER_FILTER_REASONS,
    ...(Array.isArray(profile.filterReasons) ? profile.filterReasons : []),
    ...STREAM_FILTER_REASONS,
  ])];
  const FILTER_SET = new Set(filterReasons);
  const limits = profile.limits ?? {};
  const requestedLateWindow = Number.isInteger(lateWindowSlots) && lateWindowSlots >= 0
    ? lateWindowSlots
    : (Number.isInteger(limits.lateWindowSlots) && limits.lateWindowSlots >= 0
      ? limits.lateWindowSlots
      : DEFAULT_LATE_WINDOW_SLOTS);
  const lateWindowSlotsBound = Math.min(requestedLateWindow, MAX_LATE_WINDOW_SLOTS);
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
  // Per-channel canonical slot timeline (independent across channels).
  const lastSlotByChannel = new Map();
  const lastAcceptedSlotByChannel = new Map();
  // Per-channel occupied-slot state: a Map for O(1) slot lookup plus a sorted
  // slot list for O(1) amortized expiry of stale slots and O(log W) neighbor
  // lookup on the (rare) backdated fill path. Sequential accepts never scan it.
  const occupiedStateByChannel = new Map();
  const lastArrivalElapsedByChannel = new Map();
  // Missing-samples gaps indexed by channel+epoch (sorted, disjoint slot
  // intervals) so accepts never scan the whole bounded fact ring.
  const missingGapIndexByChannel = new Map();
  // Non-destructive ambiguity telemetry: the protocol has no frame/sequence
  // identity, so raw ADC equality cannot prove a transport replay. Non-backdated
  // batches are always accepted as new continuation slots; samples whose
  // arrival-derived nominal slot already fell inside the consumed span are
  // counted here as unverified replay suspects instead of being dropped.
  let unverifiedReplaySuspects = 0;
  // Deterministic work counters for the ingest path: entries visited in the
  // occupied index and missing-gap index/ring. Sequential legal ingestion must
  // stay O(1) per sample regardless of retained window or ring size.
  const scanVisits = { occupied: 0, gap: 0 };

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
  // Missing-samples gaps are derived from the final accepted slot set, so a
  // late fill can retract or split a previously reported gap. Metadata stays
  // off the public event object via WeakMap.
  const missingGapMeta = new WeakMap();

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
      const evicted = gapRing[gapHead];
      if (evicted !== undefined && evicted !== null) {
        const evictedMeta = missingGapMeta.get(evicted);
        if (evictedMeta !== undefined) unindexMissingGap(evictedMeta);
      }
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
      lastAcceptedSlotByChannel.clear();
      occupiedStateByChannel.clear();
      lastArrivalElapsedByChannel.clear();
      lastGlobalTMs = atMs;
    }
    return event;
  }

  function canonicalTMsForSlot(slot) {
    return epochElapsedBase + slot * periodMs;
  }

  function occupiedStateFor(channel) {
    let state = occupiedStateByChannel.get(channel);
    if (state === undefined) {
      state = { map: new Map(), order: [], head: 0, keepFromSlot: 0 };
      occupiedStateByChannel.set(channel, state);
    }
    return state;
  }

  function insertOccupiedSlot(state, slot, raw) {
    state.map.set(slot, raw);
    const { order } = state;
    if (order.length === state.head) {
      if (state.head > 0) {
        order.length = 0;
        state.head = 0;
      }
      order.push(slot);
      return;
    }
    scanVisits.occupied += 1;
    if (order[order.length - 1] < slot) {
      order.push(slot);
      return;
    }
    let lo = state.head;
    let hi = order.length;
    while (lo < hi) {
      scanVisits.occupied += 1;
      const mid = (lo + hi) >>> 1;
      if (order[mid] < slot) lo = mid + 1;
      else hi = mid;
    }
    order.splice(lo, 0, slot);
  }

  function pruneOccupiedState(state, keepFromSlot) {
    if (!(keepFromSlot > state.keepFromSlot)) return;
    state.keepFromSlot = keepFromSlot;
    const { order } = state;
    while (state.head < order.length) {
      scanVisits.occupied += 1;
      if (order[state.head] >= keepFromSlot) break;
      state.map.delete(order[state.head]);
      state.head += 1;
    }
    if (state.head > 1024 && state.head * 2 > order.length) {
      order.splice(0, state.head);
      state.head = 0;
    }
  }

  function nearestOccupiedNeighbors(state, slot, lastAccepted) {
    const { order, head } = state;
    let lo = head;
    let hi = order.length;
    while (lo < hi) {
      scanVisits.occupied += 1;
      const mid = (lo + hi) >>> 1;
      if (order[mid] < slot) lo = mid + 1;
      else hi = mid;
    }
    let lower = lo > head ? order[lo - 1] : null;
    let upper = lo < order.length ? order[lo] : null;
    if (lastAccepted >= 0) {
      if (lastAccepted < slot && (lower === null || lastAccepted > lower)) lower = lastAccepted;
      if (lastAccepted > slot && (upper === null || lastAccepted < upper)) upper = lastAccepted;
    }
    return { lower, upper };
  }

  function rewriteGapRing(transform) {
    const list = [];
    for (let index = 0; index < gapSize; index += 1) {
      scanVisits.gap += 1;
      list.push(gapRing[(gapHead + index) % eventsBound]);
    }
    const next = transform(list);
    if (next === null) return false;
    let bounded = next;
    if (bounded.length > eventsBound) {
      const overflow = bounded.length - eventsBound;
      for (let index = 0; index < overflow; index += 1) {
        const dropped = bounded[index];
        if (dropped === null || dropped === undefined) continue;
        const meta = missingGapMeta.get(dropped);
        if (meta !== undefined) unindexMissingGap(meta);
      }
      bounded = bounded.slice(overflow);
      gapDropped += overflow;
    }
    gapHead = 0;
    gapSize = bounded.length;
    for (let index = 0; index < eventsBound; index += 1) {
      gapRing[index] = index < bounded.length ? bounded[index] : undefined;
    }
    return true;
  }

  function missingGapIndexFor(channel, gapEpoch, create) {
    let byEpoch = missingGapIndexByChannel.get(channel);
    if (byEpoch === undefined) {
      if (!create) return null;
      byEpoch = new Map();
      missingGapIndexByChannel.set(channel, byEpoch);
    }
    let list = byEpoch.get(gapEpoch);
    if (list === undefined) {
      if (!create) return null;
      list = [];
      byEpoch.set(gapEpoch, list);
    }
    return list;
  }

  function indexMissingGap(meta) {
    const list = missingGapIndexFor(meta.channel, meta.epoch, true);
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      scanVisits.gap += 1;
      const mid = (lo + hi) >>> 1;
      if (list[mid].startSlot < meta.startSlot) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, meta);
  }

  function unindexMissingGap(meta) {
    const list = missingGapIndexFor(meta.channel, meta.epoch, false);
    if (list === null) return;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      scanVisits.gap += 1;
      const mid = (lo + hi) >>> 1;
      if (list[mid].startSlot < meta.startSlot) lo = mid + 1;
      else hi = mid;
    }
    if (lo < list.length && list[lo] === meta) {
      list.splice(lo, 1);
    } else {
      const fallback = list.indexOf(meta);
      if (fallback >= 0) list.splice(fallback, 1);
    }
    if (list.length === 0) {
      const byEpoch = missingGapIndexByChannel.get(meta.channel);
      if (byEpoch !== undefined) {
        byEpoch.delete(meta.epoch);
        if (byEpoch.size === 0) missingGapIndexByChannel.delete(meta.channel);
      }
    }
  }

  function rebuildMissingGapIndex(channel, gapEpoch) {
    const existing = missingGapIndexByChannel.get(channel);
    if (existing !== undefined) {
      existing.delete(gapEpoch);
      if (existing.size === 0) missingGapIndexByChannel.delete(channel);
    }
    const list = [];
    for (let index = 0; index < gapSize; index += 1) {
      scanVisits.gap += 1;
      const event = gapRing[(gapHead + index) % eventsBound];
      if (event === null || event === undefined) continue;
      const meta = missingGapMeta.get(event);
      if (meta === undefined || meta.channel !== channel || meta.epoch !== gapEpoch) continue;
      list.push(meta);
    }
    if (list.length === 0) return;
    list.sort((left, right) => left.startSlot - right.startSlot);
    const byEpoch = missingGapIndexByChannel.get(channel) ?? new Map();
    byEpoch.set(gapEpoch, list);
    missingGapIndexByChannel.set(channel, byEpoch);
  }

  function findCoveringMissingGap(channel, gapEpoch, slot) {
    const list = missingGapIndexFor(channel, gapEpoch, false);
    if (list === null) return null;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      scanVisits.gap += 1;
      const mid = (lo + hi) >>> 1;
      if (list[mid].startSlot <= slot) lo = mid + 1;
      else hi = mid;
    }
    const candidate = lo > 0 ? list[lo - 1] : null;
    return candidate !== null && slot < candidate.endSlot ? candidate : null;
  }

  function hasMissingGapRange(channel, gapEpoch, startSlot, endSlot) {
    const list = missingGapIndexFor(channel, gapEpoch, false);
    if (list === null) return false;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      scanVisits.gap += 1;
      const mid = (lo + hi) >>> 1;
      if (list[mid].startSlot < startSlot) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length
      && list[lo].startSlot === startSlot
      && list[lo].endSlot === endSlot;
  }

  function addMissingGap(channel, gapEpoch, startSlot, endSlot) {
    if (!(endSlot > startSlot)) return null;
    const startMs = canonicalTMsForSlot(startSlot);
    const endMs = canonicalTMsForSlot(endSlot);
    if (!(endMs > startMs)) return null;
    const item = pushGap({
      kind: 'gap',
      reason: 'missing-samples',
      atMs: endMs,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      channel,
    });
    const meta = { channel, epoch: gapEpoch, startSlot, endSlot };
    missingGapMeta.set(item, meta);
    indexMissingGap(meta);
    return item;
  }

  function reconcileSequentialAccept(channel, gapEpoch, slot) {
    // Fast O(1) path for a slot strictly above every previously accepted slot
    // in this epoch (the normal monotonic continuation). It cannot fall inside
    // a retained gap and has no upper accepted neighbor; the only possible
    // missing interval is (lastAccepted, slot), reached after a jump/filter gap.
    const lastAccepted = lastAcceptedSlotByChannel.has(channel)
      ? lastAcceptedSlotByChannel.get(channel)
      : -1;
    if (lastAccepted >= 0 && slot > lastAccepted + 1) {
      addMissingGap(channel, gapEpoch, lastAccepted + 1, slot);
    }
  }

  function reconcileBackdatedAccept(channel, gapEpoch, slot, state) {
    // Retract or split any retained missing-samples gap that covered this
    // canonical slot; the filled slot is no longer missing. Splitting is done
    // on integer slot ranges so fractional periods and epoch bases never drift
    // into duplicate or ghost gaps. The split path emits both segments in
    // deterministic audit order (left keeps the original seq; right takes the
    // next seq only when a left segment was emitted); the adjacency recompute
    // below is a deduplicated safety net (for gaps previously evicted from the
    // bounded ring), so a right segment is normally derived here only.
    const covering = findCoveringMissingGap(channel, gapEpoch, slot);
    if (covering !== null) {
      rewriteGapRing((list) => {
        let changed = false;
        const next = [];
        for (const event of list) {
          const meta = missingGapMeta.get(event);
          if (meta === undefined || meta.channel !== channel || meta.epoch !== gapEpoch
            || slot < meta.startSlot || slot >= meta.endSlot) {
            next.push(event);
            continue;
          }
          changed = true;
          let emitted = false;
          if (slot > meta.startSlot) {
            const startMs = canonicalTMsForSlot(meta.startSlot);
            const leftEnd = canonicalTMsForSlot(slot);
            if (leftEnd > startMs) {
              const left = {
                ...event,
                atMs: leftEnd,
                startMs,
                endMs: leftEnd,
                durationMs: leftEnd - startMs,
              };
              missingGapMeta.set(left, { ...meta, endSlot: slot });
              next.push(left);
              emitted = true;
            }
          }
          if (slot + 1 < meta.endSlot) {
            const rightStart = canonicalTMsForSlot(slot + 1);
            const rightEnd = canonicalTMsForSlot(meta.endSlot);
            if (rightEnd > rightStart) {
              const right = {
                ...event,
                ...(emitted ? { seq: ++gapSeq } : {}),
                atMs: rightEnd,
                startMs: rightStart,
                endMs: rightEnd,
                durationMs: rightEnd - rightStart,
              };
              missingGapMeta.set(right, { ...meta, startSlot: slot + 1 });
              next.push(right);
            }
          }
        }
        return changed ? next : null;
      });
      rebuildMissingGapIndex(channel, gapEpoch);
    }

    // Recompute the missing intervals adjacent to the newly accepted slot from
    // the final accepted neighbors (including out-of-order late fills).
    const lastAccepted = lastAcceptedSlotByChannel.has(channel)
      ? lastAcceptedSlotByChannel.get(channel)
      : -1;
    const { lower, upper } = nearestOccupiedNeighbors(state, slot, lastAccepted);
    if (lower !== null && slot > lower + 1) {
      if (!hasMissingGapRange(channel, gapEpoch, lower + 1, slot)) {
        addMissingGap(channel, gapEpoch, lower + 1, slot);
      }
    }
    if (upper !== null && upper > slot + 1) {
      if (!hasMissingGapRange(channel, gapEpoch, slot + 1, upper)) {
        addMissingGap(channel, gapEpoch, slot + 1, upper);
      }
    }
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
    // Original batch length and original indices define the slot span; a
    // filtered value only leaves a hole at its own original slot.
    const batchLength = list.length;
    // Slot assignment compares the arrival time against canonical absolute
    // epoch boundaries (epochAnchorAt + k * periodMs) instead of adding a fixed
    // slot epsilon, which would lift samples genuinely just below a boundary
    // into the next slot. Plain floor gives a candidate; a bounded constant-step
    // correction absorbs floor rounding in either direction (e.g. an exact
    // fractional-rate boundary computing as 8.999999999999998, or subtraction
    // rounding at a large session anchor).
    let currentSlot = 0;
    if (Number.isFinite(atActual) && Number.isFinite(epochAnchorAt)) {
      const offsetSlots = (atActual - epochAnchorAt) / periodMs;
      if (Number.isFinite(offsetSlots)) {
        currentSlot = Math.max(0, Math.floor(offsetSlots));
        if (Number.isFinite(currentSlot)) {
          for (let step = 0; step < 4; step += 1) {
            const nextBoundary = epochAnchorAt + (currentSlot + 1) * periodMs;
            if (Number.isFinite(nextBoundary) && atActual >= nextBoundary) {
              currentSlot += 1;
              continue;
            }
            if (currentSlot > 0) {
              const boundary = epochAnchorAt + currentSlot * periodMs;
              if (Number.isFinite(boundary) && atActual < boundary) {
                currentSlot -= 1;
                continue;
              }
            }
            break;
          }
        }
      }
    }
    const desiredStartSlot = Math.max(0, currentSlot - (batchLength - 1));
    const nominalEndSlot = desiredStartSlot + batchLength - 1;
    const previousBatchSlot = lastSlotByChannel.has(channel) ? lastSlotByChannel.get(channel) : -1;
    const previousArrivalElapsed = lastArrivalElapsedByChannel.has(channel)
      ? lastArrivalElapsedByChannel.get(channel)
      : null;
    const backdated = previousArrivalElapsed !== null && elapsed < previousArrivalElapsed;
    let batchStartSlot;
    if (backdated) {
      // A batch arriving with a clock earlier than this channel's previous
      // arrival is late. Inside the bounded window it keeps its nominal
      // original slots (filling holes / matching alignKey); outside it is
      // rejected explicitly with a gap report.
      const lateBySlots = previousBatchSlot - nominalEndSlot;
      if (lateBySlots > lateWindowSlotsBound) {
        const startTMs = canonicalTMsForSlot(desiredStartSlot);
        const endTMs = canonicalTMsForSlot(nominalEndSlot + 1);
        filteredCounts['late-sample'] = (filteredCounts['late-sample'] ?? 0) + batchLength;
        for (let index = 0; index < batchLength; index += 1) {
          const slot = desiredStartSlot + index;
          rejected.push({
            index,
            reason: 'late-sample',
            slot,
            tMs: canonicalTMsForSlot(slot),
          });
        }
        pushGap({
          kind: 'gap',
          reason: 'late-sample',
          atMs: startTMs,
          startMs: startTMs,
          endMs: endTMs,
          durationMs: Math.max(0, endTMs - startTMs),
          count: batchLength,
          channel,
          lateBySlots,
          lateWindowSlots: lateWindowSlotsBound,
        });
        return { accepted, rejected };
      }
      batchStartSlot = desiredStartSlot;
    } else {
      // Non-backdated batches always continue at the next unconsumed slot, the
      // same continuation as the pre-heuristic base behavior. Raw ADC value
      // equality is not replay evidence: periodic readings, repeated values and
      // shared boundary samples across advancing clock edges are all legal.
      // Potential replays are recorded as non-destructive uncertainty instead.
      batchStartSlot = Math.max(desiredStartSlot, previousBatchSlot + 1);
    }
    const batchEndSlot = batchStartSlot + batchLength - 1;
    const state = occupiedStateFor(channel);
    const occupied = state.map;
    if (!backdated) {
      const overlapEnd = Math.min(nominalEndSlot, previousBatchSlot);
      if (overlapEnd >= desiredStartSlot) {
        unverifiedReplaySuspects += overlapEnd - desiredStartSlot + 1;
      }
    }
    for (let index = 0; index < batchLength; index += 1) {
      const slot = batchStartSlot + index;
      const tMs = canonicalTMsForSlot(slot);
      if (index >= maxPendingSamples) {
        noteFilter('overflow', { atMs: tMs, channel });
        rejected.push({ index, reason: 'overflow', slot, tMs });
        continue;
      }
      const reason = classify(channel, list[index], config);
      if (reason !== null) {
        noteFilter(FILTER_SET.has(reason) ? reason : 'dirty-packet', { atMs: tMs, channel });
        rejected.push({ index, reason, slot, tMs });
        continue;
      }
      if (occupied.has(slot)) {
        // The canonical slot already holds a sample for this channel; a late
        // duplicate inside the window cannot rewrite the accepted slot.
        noteFilter('late-sample', { atMs: tMs, channel });
        rejected.push({ index, reason: 'late-sample', slot, tMs });
        continue;
      }
      const previousAcceptedSlot = lastAcceptedSlotByChannel.has(channel)
        ? lastAcceptedSlotByChannel.get(channel)
        : -1;
      if (backdated) {
        reconcileBackdatedAccept(channel, epoch, slot, state);
      } else {
        reconcileSequentialAccept(channel, epoch, slot);
      }
      const seq = ++nextSeq;
      const sample = Object.freeze({
        seq,
        tMs,
        epoch,
        slot,
        alignKey: `${epoch}:${slot}`,
        channel,
        sourceIndex: index,
        batchLength,
        raw: list[index],
        scale: config.scale,
        unit: config.unit,
        value: scaledNumber(list[index], config.scale),
      });
      appendRaw(sample);
      accepted.push(sample);
      insertOccupiedSlot(state, slot, list[index]);
      if (slot > previousAcceptedSlot) {
        lastAcceptedSlotByChannel.set(channel, slot);
      }
      if (Number.isFinite(tMs) && (!Number.isFinite(lastGlobalTMs) || tMs > lastGlobalTMs)) {
        lastGlobalTMs = tMs;
      }
    }
    const consumedEndSlot = Math.max(previousBatchSlot, batchEndSlot);
    lastSlotByChannel.set(channel, consumedEndSlot);
    lastArrivalElapsedByChannel.set(
      channel,
      previousArrivalElapsed === null ? elapsed : Math.max(previousArrivalElapsed, elapsed),
    );
    // Keep only recently occupied slots (bounded by processable batch span and
    // the late window) so long sessions never grow memory without bound. The
    // sorted slot index expires the stale prefix incrementally in O(1) amortized
    // work instead of copying every retained occupied key per batch.
    const keepFromSlot = Math.max(0, consumedEndSlot - maxPendingSamples - lateWindowSlotsBound - 1);
    pruneOccupiedState(state, keepFromSlot);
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
    // Late fills can insert earlier canonical times after later ones, so derive
    // the retained extent from min/max canonical time rather than ring order.
    let effectiveFrom = fromMs;
    let effectiveTo = toMs;
    const retained = validSampleList(undefined, undefined);
    let minRetainedT = Infinity;
    let maxRetainedT = -Infinity;
    for (const sample of retained) {
      if (!Number.isFinite(sample.tMs)) continue;
      if (sample.tMs < minRetainedT) minRetainedT = sample.tMs;
      if (sample.tMs > maxRetainedT) maxRetainedT = sample.tMs;
    }
    if (effectiveFrom === undefined) {
      effectiveFrom = Number.isFinite(minRetainedT) ? Math.floor(minRetainedT / widthInput) * widthInput : 0;
    } else {
      effectiveFrom = Math.floor(effectiveFrom / widthInput) * widthInput;
    }
    if (effectiveTo === undefined) {
      effectiveTo = Number.isFinite(maxRetainedT)
        ? Math.floor(maxRetainedT / widthInput) * widthInput + widthInput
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

    // Pair voltage/current (all channels) by canonical epoch+slot alignKey first;
    // then place each aligned slot into display buckets by its canonical time.
    // Both maps are bounded by retained samples.
    const slotsByKey = new Map();
    for (const sample of retained) {
      let slot = slotsByKey.get(sample.alignKey);
      if (slot === undefined) {
        slot = {
          alignKey: sample.alignKey,
          epoch: sample.epoch,
          slot: sample.slot,
          tMs: sample.tMs,
          seq: sample.seq,
          channels: {},
        };
        slotsByKey.set(sample.alignKey, slot);
      } else {
        if (sample.seq < slot.seq) slot.seq = sample.seq;
        if (sample.tMs < slot.tMs) slot.tMs = sample.tMs;
      }
      slot.channels[sample.channel] = sample;
    }
    const slotsByBucket = new Map();
    for (const slot of slotsByKey.values()) {
      if (slot.tMs < effectiveFrom || slot.tMs >= effectiveTo) continue;
      const index = Math.floor(slot.tMs / widthInput);
      const bucket = bucketFor(index);
      bucket.sampleCount += Object.keys(slot.channels).length;
      let slots = slotsByBucket.get(index);
      if (slots === undefined) {
        slots = [];
        slotsByBucket.set(index, slots);
      }
      slots.push(slot);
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
      for (const slot of [...slots].sort((left, right) => (left.tMs - right.tMs) || (left.seq - right.seq))) {
        const snapshot = {
          seq: slot.seq,
          tMs: slot.tMs,
          slot: slot.slot,
          alignKey: slot.alignKey,
        };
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
          if (Number.isInteger(sample.sourceIndex)) {
            snapshot[`${channelId}SourceIndex`] = sample.sourceIndex;
          }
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
    // Bounded-memory diagnostics for the retained occupied-slot index: the Map
    // and the sorted order list must expire the same stale prefix on prune, so
    // their live sizes stay equal and bounded across long sessions.
    let retainedOccupiedCount = 0;
    let retainedOccupiedOrderCount = 0;
    for (const state of occupiedStateByChannel.values()) {
      retainedOccupiedCount += state.map.size;
      retainedOccupiedOrderCount += state.order.length - state.head;
    }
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
      unverifiedReplaySuspects,
      scanVisits: { occupied: scanVisits.occupied, gap: scanVisits.gap },
      retainedOccupiedCount,
      retainedOccupiedOrderCount,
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
