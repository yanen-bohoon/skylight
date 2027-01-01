/**
 * Bounded capture stores and event ring for the optional logic analyzer module.
 *
 * - Burst captures are linear up to 1 MiB (never unbounded).
 * - Stream captures use a bounded byte ring; overwritten bytes are counted, not
 *   silently replaced, and eviction stays sample-aligned for 16-bit captures.
 * - Event ring capacity is capped at 4096 with monotonic integer cursors.
 */

import { LOGIC_ERROR_CODES, LOGIC_LIMITS } from './logic-contract.js';
import { parsePhaseProof } from './logic-analysis.js';

function copyBytes(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Uint8Array.from(bytes ?? []);
}

export const MAX_STORE_BREAKS = 16384;
export const BREAK_TABLE_OVERFLOW_REASON = 'break-table-overflow';

function normalizeBreakReasons(input) {
  const list = Array.isArray(input) ? input : [input];
  const reasons = [];
  for (const item of list) {
    if (typeof item !== 'string' || item.trim() === '') continue;
    const reason = item.trim();
    if (!reasons.includes(reason)) reasons.push(reason);
  }
  return reasons;
}

/**
 * Carry only structurally valid 16-bit phase proofs through the bounded break
 * table using the shared strict validator: exact
 * {kind:'frame-start-verified', payloadOffsetBytes:0} anchor or a non-negative
 * safe integer lostByteCount/lostBytes on a proof-eligible break reason.
 * Malformed, contradictory or alias-mismatched meta is rejected as a whole.
 */
function extractBreakProofMeta(meta, reasons) {
  const parsed = parsePhaseProof(meta, { reasons });
  if (parsed.state !== 'valid') return { state: parsed.state, proof: null };
  const proof = {};
  if (parsed.anchor !== null) proof.anchor = { ...parsed.anchor };
  if (parsed.lostByteCount !== null) proof.lostByteCount = parsed.lostByteCount;
  return { state: 'valid', proof };
}

function rejectBreakProof(target) {
  target.proofInvalid = true;
  delete target.anchor;
  delete target.lostByteCount;
}

function mergeBreakProof(target, resolution) {
  if (resolution.state === 'none') return;
  if (resolution.state === 'invalid' || target.proofInvalid === true) {
    rejectBreakProof(target);
    return;
  }
  const proof = resolution.proof;
  if (proof === null) return;
  const proofKind = proof.anchor !== undefined ? 'anchor' : 'lost';
  const targetKind = target.anchor !== undefined ? 'anchor' : (target.lostByteCount !== undefined ? 'lost' : 'none');
  if (targetKind === 'none') {
    if (proof.anchor !== undefined) target.anchor = { ...proof.anchor };
    if (proof.lostByteCount !== undefined) target.lostByteCount = proof.lostByteCount;
    return;
  }
  if (targetKind !== proofKind || (proofKind === 'lost' && target.lostByteCount !== proof.lostByteCount)) {
    // Conflicting proofs folded onto the same offset fail closed.
    rejectBreakProof(target);
  }
}

/**
 * Continuity breaks are boundaries in the concatenated payload store where the
 * captured device sample stream is not continuous (seq gap, bad frame, resync).
 * Missing duration is unknown, so each entry records the byte offset of the
 * discontinuity plus one or more reasons instead of inventing sample counts.
 *
 * When the bounded table is full, later break offsets cannot be stored. Instead
 * of silently forgetting them (which would splice samples across a lost break),
 * the tracker keeps the earliest dropped offset as a fail-closed overflow
 * sentinel that taints the whole suffix to the end of the store.
 */
export function createBreakTracker({ maxBreaks = MAX_STORE_BREAKS } = {}) {
  const entries = [];
  // Same-offset merges (and conflict poisoning) apply to any entry in the
  // table, not only the most recently appended one, so out-of-order break
  // writes collapse onto one offset-keyed entry.
  const entriesByOffset = new Map();
  let dropped = 0;
  let firstDroppedOffset = null;
  const droppedReasons = [];

  function isOverflowInput(normalized, meta) {
    return meta?.overflow === true
      || meta?.taintToEnd === true
      || normalized.includes(BREAK_TABLE_OVERFLOW_REASON);
  }

  function canonicalOverflowReasons(normalized) {
    const merged = [BREAK_TABLE_OVERFLOW_REASON];
    for (const reason of normalized) {
      if (reason !== BREAK_TABLE_OVERFLOW_REASON && !merged.includes(reason)) merged.push(reason);
    }
    return merged;
  }

  function sourceDroppedBreaks(meta) {
    return Number.isInteger(meta?.droppedBreaks) && meta.droppedBreaks > 0 ? meta.droppedBreaks : 0;
  }

  function recordDropped(offset, reasons, count) {
    dropped += count;
    if (firstDroppedOffset === null || offset < firstDroppedOffset) firstDroppedOffset = offset;
    for (const reason of reasons) {
      if (reason === BREAK_TABLE_OVERFLOW_REASON) continue;
      if (!droppedReasons.includes(reason)) droppedReasons.push(reason);
    }
  }

  return {
    add(offsetBytes, reasons, meta = null) {
      if (!Number.isFinite(offsetBytes) || offsetBytes < 0) return null;
      const offset = Math.trunc(offsetBytes);
      const normalized = normalizeBreakReasons(reasons);
      if (normalized.length === 0) return null;
      const overflowInput = isOverflowInput(normalized, meta);
      const sourceDropped = sourceDroppedBreaks(meta);
      const proofResolution = overflowInput
        ? { state: 'none', proof: null }
        : extractBreakProofMeta(meta, normalized);
      const existing = entriesByOffset.get(offset);
      if (existing !== undefined) {
        if (overflowInput) {
          const merged = canonicalOverflowReasons([...existing.reasons, ...normalized]);
          existing.reasons = merged;
          existing.reason = merged[0];
          existing.overflow = true;
          existing.taintToEnd = true;
          delete existing.anchor;
          delete existing.lostByteCount;
          delete existing.proofInvalid;
          if (sourceDropped > 0) {
            const prior = Number.isInteger(existing.droppedBreaks) ? existing.droppedBreaks : 0;
            existing.droppedBreaks = prior + sourceDropped;
          }
        } else {
          for (const reason of normalized) {
            if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
          }
          if (existing.overflow === true) {
            existing.taintToEnd = true;
            delete existing.anchor;
            delete existing.lostByteCount;
            delete existing.proofInvalid;
            return existing;
          }
          // Reasons merged onto an existing proof can invalidate it (e.g. a
          // resync reason), so re-validate the combined break before keeping
          // or attaching a proof.
          if (existing.proofInvalid === true) {
            rejectBreakProof(existing);
          } else if (existing.anchor !== undefined || existing.lostByteCount !== undefined) {
            const combined = parsePhaseProof(
              {
                ...(existing.anchor === undefined ? {} : { anchor: existing.anchor }),
                ...(existing.lostByteCount === undefined ? {} : { lostByteCount: existing.lostByteCount }),
              },
              { reasons: existing.reasons },
            );
            if (combined.state !== 'valid') rejectBreakProof(existing);
          }
          if (proofResolution.state === 'valid') {
            const combined = parsePhaseProof(proofResolution.proof, { reasons: existing.reasons });
            mergeBreakProof(existing, combined.state === 'valid'
              ? { state: 'valid', proof: proofResolution.proof }
              : { state: 'invalid', proof: null });
          } else {
            mergeBreakProof(existing, proofResolution);
          }
        }
        return existing;
      }
      if (entries.length >= maxBreaks) {
        if (overflowInput) {
          // Copying an overflow sentinel from another store is not a new
          // ordinary dropped break: merge its real dropped count, earliest
          // dropped offset, taint-to-end and deduplicated reasons.
          recordDropped(offset, canonicalOverflowReasons(normalized), sourceDropped > 0 ? sourceDropped : 1);
        } else {
          recordDropped(offset, normalized, 1);
        }
        return null;
      }
      let entry;
      if (overflowInput) {
        const merged = canonicalOverflowReasons(normalized);
        entry = { offsetBytes: offset, reason: merged[0], reasons: merged };
        entry.overflow = true;
        entry.taintToEnd = true;
        if (sourceDropped > 0) entry.droppedBreaks = sourceDropped;
      } else {
        entry = { offsetBytes: offset, reason: normalized[0], reasons: normalized };
        if (proofResolution.state === 'valid' && proofResolution.proof !== null) {
          if (proofResolution.proof.anchor !== undefined) entry.anchor = { ...proofResolution.proof.anchor };
          if (proofResolution.proof.lostByteCount !== undefined) entry.lostByteCount = proofResolution.proof.lostByteCount;
        } else if (proofResolution.state === 'invalid') {
          entry.proofInvalid = true;
        }
      }
      entries.push(entry);
      entriesByOffset.set(offset, entry);
      return entry;
    },
    list() {
      // Canonical ascending offset order regardless of write order; the
      // overflow sentinel stays appended because its offset may not be the
      // highest when out-of-order writes were dropped.
      const ordered = [...entries].sort((a, b) => a.offsetBytes - b.offsetBytes);
      const result = ordered.map((entry) => ({
        offsetBytes: entry.offsetBytes,
        reason: entry.reason,
        reasons: [...entry.reasons],
        ...(entry.overflow === true
          ? {
            overflow: true,
            taintToEnd: true,
            ...(Number.isInteger(entry.droppedBreaks) ? { droppedBreaks: entry.droppedBreaks } : {}),
          }
          : entry.proofInvalid === true
            // Conflict poison is sticky: export it so copying the entry into
            // another tracker/Burst/Stream store keeps the offset fail-closed
            // against any later proof written at the same offset.
            ? { proofInvalid: true }
            : {
              ...(entry.anchor === undefined ? {} : { anchor: { ...entry.anchor } }),
              ...(Number.isInteger(entry.lostByteCount) ? { lostByteCount: entry.lostByteCount } : {}),
            }),
      }));
      if (dropped > 0) {
        const reasons = [BREAK_TABLE_OVERFLOW_REASON];
        for (const reason of droppedReasons) {
          if (reason !== BREAK_TABLE_OVERFLOW_REASON && !reasons.includes(reason)) reasons.push(reason);
        }
        result.push({
          offsetBytes: firstDroppedOffset,
          reason: BREAK_TABLE_OVERFLOW_REASON,
          reasons,
          overflow: true,
          taintToEnd: true,
          droppedBreaks: dropped,
        });
      }
      return result;
    },
    stats() {
      return {
        breakCount: entries.length,
        breaksDropped: dropped,
        breaksOverflow: dropped > 0,
        ...(firstDroppedOffset === null ? {} : { firstDroppedOffsetBytes: firstDroppedOffset }),
      };
    },
  };
}

/** Linear capture store used for Mode A bursts (max 1 MiB). */
export function createBurstStore({ maxBytes = LOGIC_LIMITS.maxCaptureBytes } = {}) {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : LOGIC_LIMITS.maxCaptureBytes;
  let capacity = Math.min(limit, 65536);
  let buffer = new Uint8Array(capacity);
  let length = 0;
  let overflowBytes = 0;
  let totalReceived = 0;
  const breakTracker = createBreakTracker();

  function ensure(needed) {
    if (needed <= capacity) return;
    while (capacity < needed) capacity = Math.min(limit, capacity * 2);
    const next = new Uint8Array(capacity);
    next.set(buffer.subarray(0, length), 0);
    buffer = next;
  }

  return {
    mode: 'burst',
    append(bytes) {
      const incoming = copyBytes(bytes);
      totalReceived += incoming.length;
      const room = limit - length;
      const accept = Math.min(room, incoming.length);
      if (accept > 0) {
        ensure(length + accept);
        buffer.set(incoming.subarray(0, accept), length);
        length += accept;
      }
      if (incoming.length > accept) overflowBytes += incoming.length - accept;
      return accept;
    },
    read(offsetBytes, limitBytes) {
      if (!Number.isInteger(offsetBytes) || offsetBytes < 0) {
        return { ok: false, reason: 'invalid-offset' };
      }
      if (offsetBytes > length) {
        return { ok: true, bytes: new Uint8Array(0), nextOffset: offsetBytes, eof: true };
      }
      const take = Math.min(limitBytes, length - offsetBytes);
      return {
        ok: true,
        bytes: buffer.slice(offsetBytes, offsetBytes + take),
        nextOffset: offsetBytes + take,
        eof: offsetBytes + take >= length,
      };
    },
    recordBreak(offsetBytes, reasons, meta = null) {
      return breakTracker.add(offsetBytes, reasons, meta);
    },
    addBreak(offsetBytes, reasons, meta = null) {
      return breakTracker.add(offsetBytes, reasons, meta);
    },
    breaks() {
      return breakTracker.list();
    },
    stats() {
      return {
        totalBytes: length,
        totalReceived,
        bufferedBytes: length,
        oldestOffset: 0,
        newestOffset: length,
        overwrittenBytes: 0,
        overflowBytes,
        capacityBytes: limit,
        ...breakTracker.stats(),
      };
    },
    allBytes() {
      return buffer.slice(0, length);
    },
  };
}

/** Bounded circular byte ring used for Mode B streaming captures. */
export function createStreamRing({
  capacityBytes = LOGIC_LIMITS.defaultHostRingBytes,
  sampleBytes = 1,
} = {}) {
  const alignment = Number.isInteger(sampleBytes) && sampleBytes > 1 ? sampleBytes : 1;
  let capacity = Number.isInteger(capacityBytes) && capacityBytes > 0
    ? Math.min(capacityBytes, LOGIC_LIMITS.maxHostRingBytes)
    : LOGIC_LIMITS.defaultHostRingBytes;
  if (capacity % alignment !== 0) capacity -= capacity % alignment;
  if (capacity < alignment) capacity = alignment;
  let buffer = new Uint8Array(capacity);
  let start = 0;
  let size = 0;
  let totalReceived = 0;
  let overwrittenBytes = 0;
  const breakTracker = createBreakTracker();

  function dropFront(count) {
    const drop = Math.min(size, count);
    const aligned = alignment > 1 ? Math.ceil(drop / alignment) * alignment : drop;
    const actual = Math.min(size, aligned);
    if (actual <= 0) return 0;
    start = (start + actual) % capacity;
    size -= actual;
    overwrittenBytes += actual;
    return actual;
  }

  function writeRaw(bytes) {
    if (bytes.length === 0) return;
    const end = (start + size) % capacity;
    const first = Math.min(bytes.length, capacity - end);
    buffer.set(bytes.subarray(0, first), end);
    if (first < bytes.length) buffer.set(bytes.subarray(first), 0);
    size += bytes.length;
  }

  return {
    mode: 'stream',
    append(bytes) {
      const incoming = copyBytes(bytes);
      if (incoming.length === 0) return 0;
      totalReceived += incoming.length;
      if (incoming.length >= capacity) {
        // Everything currently buffered is evicted plus the head of this chunk.
        const keepLength = alignment > 1 ? capacity - (capacity % alignment) : capacity;
        const keep = incoming.subarray(incoming.length - keepLength);
        const droppedExisting = size;
        const droppedIncoming = incoming.length - keep.length;
        overwrittenBytes += droppedExisting + droppedIncoming;
        buffer = new Uint8Array(capacity);
        start = 0;
        size = 0;
        writeRaw(keep);
        return incoming.length;
      }
      if (size + incoming.length > capacity) {
        const need = size + incoming.length - capacity;
        dropFront(need);
      }
      writeRaw(incoming);
      return incoming.length;
    },
    read(offsetBytes, limitBytes) {
      if (!Number.isInteger(offsetBytes) || offsetBytes < 0) {
        return { ok: false, reason: 'invalid-offset' };
      }
      const oldest = totalReceived - size;
      const newest = totalReceived;
      if (offsetBytes < oldest) {
        return {
          ok: false,
          reason: 'overwritten',
          code: LOGIC_ERROR_CODES.CURSOR_EXPIRED,
          oldestOffset: oldest,
          newestOffset: newest,
          overwrittenBytes,
        };
      }
      if (offsetBytes >= newest) {
        return { ok: true, bytes: new Uint8Array(0), nextOffset: offsetBytes, eof: true, oldestOffset: oldest, newestOffset: newest };
      }
      const take = Math.min(limitBytes, newest - offsetBytes);
      const relative = offsetBytes - oldest;
      const begin = (start + relative) % capacity;
      const out = new Uint8Array(take);
      const first = Math.min(take, capacity - begin);
      out.set(buffer.subarray(begin, begin + first), 0);
      if (first < take) out.set(buffer.subarray(0, take - first), first);
      return {
        ok: true,
        bytes: out,
        nextOffset: offsetBytes + take,
        eof: offsetBytes + take >= newest,
        oldestOffset: oldest,
        newestOffset: newest,
      };
    },
    recordBreak(offsetBytes, reasons, meta = null) {
      return breakTracker.add(offsetBytes, reasons, meta);
    },
    addBreak(offsetBytes, reasons, meta = null) {
      return breakTracker.add(offsetBytes, reasons, meta);
    },
    breaks() {
      return breakTracker.list();
    },
    stats() {
      return {
        totalBytes: totalReceived,
        bufferedBytes: size,
        oldestOffset: totalReceived - size,
        newestOffset: totalReceived,
        overwrittenBytes,
        overflowBytes: 0,
        capacityBytes: capacity,
        ...breakTracker.stats(),
      };
    },
    allBytes() {
      const oldest = totalReceived - size;
      if (size === 0) return new Uint8Array(0);
      return this.read(oldest, size).bytes;
    },
  };
}

/** Event ring with integer cursor semantics and generation/capture binding. */
export function createLogicEventRing({ capacity = LOGIC_LIMITS.maxEventsRing, now = Date.now } = {}) {
  const limit = Number.isInteger(capacity) && capacity > 0
    ? Math.min(capacity, LOGIC_LIMITS.maxEventsRing)
    : LOGIC_LIMITS.maxEventsRing;
  const entries = [];
  let nextSeq = 1;
  let dropped = 0;

  function oldestSeq() {
    return entries.length === 0 ? nextSeq : entries[0].seq;
  }
  function newestSeq() {
    return entries.length === 0 ? nextSeq - 1 : entries[entries.length - 1].seq;
  }

  return {
    capacity: limit,
    append(type, data = {}, { captureId = null, generation = 0 } = {}) {
      const entry = Object.freeze({
        seq: nextSeq,
        cursor: nextSeq,
        at: now(),
        type,
        data,
        captureId,
        generation,
      });
      nextSeq += 1;
      entries.push(entry);
      while (entries.length > limit) {
        entries.shift();
        dropped += 1;
      }
      return entry;
    },
    stats() {
      return {
        capacity: limit,
        oldestSeq: oldestSeq(),
        newestSeq: newestSeq(),
        dropped,
        count: entries.length,
      };
    },
    read({
      afterCursor = undefined,
      limit: pageLimit = undefined,
      captureId = undefined,
      generation = undefined,
      fromMs = undefined,
      toMs = undefined,
    } = {}) {
      const maxLimit = LOGIC_LIMITS.maxEventsLimit;
      const defaultLimit = LOGIC_LIMITS.defaultEventsLimit;
      if (pageLimit !== undefined && (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > maxLimit)) {
        return { ok: false, reason: 'invalid-limit', code: LOGIC_ERROR_CODES.INVALID_ARGUMENT };
      }
      if (fromMs !== undefined && (!Number.isFinite(fromMs) || fromMs < 0)) {
        return { ok: false, reason: 'invalid-from-ms', code: LOGIC_ERROR_CODES.INVALID_ARGUMENT };
      }
      if (toMs !== undefined && (!Number.isFinite(toMs) || toMs < 0)) {
        return { ok: false, reason: 'invalid-to-ms', code: LOGIC_ERROR_CODES.INVALID_ARGUMENT };
      }
      if (fromMs !== undefined && toMs !== undefined && toMs < fromMs) {
        return { ok: false, reason: 'invalid-range', code: LOGIC_ERROR_CODES.INVALID_ARGUMENT };
      }
      if (afterCursor !== undefined && (!Number.isInteger(afterCursor) || afterCursor < 0)) {
        return { ok: false, reason: 'invalid-cursor', code: LOGIC_ERROR_CODES.INVALID_ARGUMENT };
      }
      const visible = entries.filter((entry) => (
        (generation === undefined || entry.generation === generation)
        && (captureId === undefined || entry.captureId === captureId)
      ));
      const oldestVisible = visible.length === 0 ? null : visible[0].seq;
      const newestVisible = visible.length === 0 ? null : visible[visible.length - 1].seq;
      if (afterCursor !== undefined) {
        if (newestVisible !== null && afterCursor > newestVisible) {
          return {
            ok: false,
            code: LOGIC_ERROR_CODES.CURSOR_EXPIRED,
            reason: 'cursor-ahead',
            oldestSeq: oldestSeq(),
            newestSeq: newestSeq(),
            capacity: limit,
            dropped,
          };
        }
        const boundary = entries.find((entry) => entry.seq === afterCursor);
        if (boundary !== undefined && generation !== undefined && boundary.generation !== generation) {
          return {
            ok: false,
            code: LOGIC_ERROR_CODES.CURSOR_EXPIRED,
            reason: 'generation-changed',
            oldestSeq: oldestSeq(),
            newestSeq: newestSeq(),
            capacity: limit,
            dropped,
          };
        }
        if (newestVisible !== null && afterCursor !== 0 && afterCursor < oldestVisible - 1) {
          return {
            ok: false,
            code: LOGIC_ERROR_CODES.CURSOR_EXPIRED,
            reason: 'cursor-too-old',
            oldestSeq: oldestSeq(),
            newestSeq: newestSeq(),
            capacity: limit,
            dropped,
          };
        }
        if (newestVisible === null && afterCursor > 0 && entries.length === 0) {
          return {
            ok: false,
            code: LOGIC_ERROR_CODES.CURSOR_EXPIRED,
            reason: 'ring-empty',
            oldestSeq: oldestSeq(),
            newestSeq: newestSeq(),
            capacity: limit,
            dropped,
          };
        }
      }
      const pageSize = pageLimit ?? defaultLimit;
      const startAfter = afterCursor === undefined ? -Infinity : afterCursor;
      const filtered = visible.filter((entry) => (
        entry.seq > startAfter
        && (fromMs === undefined || entry.at >= fromMs)
        && (toMs === undefined || entry.at < toMs)
      ));
      const page = filtered.slice(0, pageSize);
      return {
        ok: true,
        events: page.map((entry) => ({
          seq: entry.seq,
          cursor: entry.cursor,
          at: entry.at,
          type: entry.type,
          data: entry.data,
          captureId: entry.captureId,
          generation: entry.generation,
        })),
        nextCursor: page.length > 0 ? page[page.length - 1].seq : (afterCursor ?? 0),
        oldestSeq: oldestSeq(),
        newestSeq: newestSeq(),
        capacity: limit,
        dropped,
        hasMore: filtered.length > page.length,
      };
    },
  };
}
