/**
 * Bounded front-end fact event ring for one power session with an explicit
 * integer sequence cursor. Cursor expiry is a structured error, never a
 * silent gap. `cursor`/`afterCursor` both mean "last delivered sequence";
 * `nextCursor` is the value to pass back on the next read (never skips).
 */

import {
  POWER_ERROR_CODES,
  POWER_LIMITS,
  powerError,
} from './power-contract.js';

export function createPowerEventRing({
  capacity = POWER_LIMITS.maxEvents,
  now = Date.now,
} = {}) {
  const bound = Number.isInteger(capacity) && capacity > 0
    ? Math.min(capacity, POWER_LIMITS.maxEvents)
    : POWER_LIMITS.maxEvents;
  const ring = new Array(bound);
  let head = 0;
  let size = 0;
  let nextSeq = 1;
  let dropped = 0;

  function append(type, data = {}) {
    if (typeof type !== 'string' || type.trim() === '') throw new TypeError('power event type must be a non-empty string');
    const event = {
      seq: nextSeq,
      at: now(),
      type,
      data: data !== null && typeof data === 'object' && !Array.isArray(data) ? data : {},
    };
    nextSeq += 1;
    if (size < bound) {
      ring[(head + size) % bound] = event;
      size += 1;
    } else {
      ring[head] = event;
      head = (head + 1) % bound;
      dropped += 1;
    }
    return event;
  }

  function read({ cursor = undefined, afterCursor = undefined, limit = undefined, fromMs = undefined, toMs = undefined, filter = null } = {}) {
    const after = afterCursor ?? cursor ?? 0;
    const maxLimit = POWER_LIMITS.maxEventsLimit;
    const window = limit === undefined ? POWER_LIMITS.defaultEventsLimit : limit;
    if (!Number.isInteger(after) || after < 0) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'cursor must be a non-negative integer', {
        reason: 'invalid-cursor',
      });
    }
    if (cursor !== undefined && afterCursor !== undefined && cursor !== afterCursor) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'cursor and afterCursor must match when both are supplied', {
        reason: 'ambiguous-cursor',
      });
    }
    if (!Number.isInteger(window) || window < 1 || window > maxLimit) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `limit must be an integer 1..${maxLimit}`, {
        reason: 'event-limit-out-of-range',
      });
    }
    if (fromMs !== undefined && (typeof fromMs !== 'number' || !Number.isFinite(fromMs) || fromMs < 0)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'fromMs must be a non-negative finite number', {
        reason: 'invalid-time-range',
      });
    }
    if (toMs !== undefined && (typeof toMs !== 'number' || !Number.isFinite(toMs) || toMs < 0)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'toMs must be a non-negative finite number', {
        reason: 'invalid-time-range',
      });
    }
    if (fromMs !== undefined && toMs !== undefined && toMs < fromMs) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'toMs must be >= fromMs', {
        reason: 'invalid-time-range',
      });
    }
    const oldestSeq = size > 0 ? ring[head].seq : null;
    const newestSeq = size > 0 ? ring[(head + size - 1) % bound].seq : 0;
    if (size > 0 && after < oldestSeq - 1) {
      return powerError(POWER_ERROR_CODES.CURSOR_EXPIRED, 'event cursor is older than the retained ring', {
        reason: 'cursor-expired',
        cursor: after,
        oldestSeq,
        newestSeq,
        capacity: bound,
      });
    }
    const timeMatches = (event) => {
      if (fromMs !== undefined && event.at < fromMs) return false;
      if (toMs !== undefined && event.at >= toMs) return false;
      return true;
    };
    const filterMatches = (event) => (typeof filter === 'function' ? filter(event) === true : true);
    const events = [];
    if (size > 0 && after < newestSeq) {
      for (let index = 0; index < size && events.length < window; index += 1) {
        const event = ring[(head + index) % bound];
        if (event.seq <= after) continue;
        if (!timeMatches(event) || !filterMatches(event)) continue;
        events.push({ ...event, data: { ...event.data } });
      }
    }
    const lastSeq = events.length > 0
      ? events[events.length - 1].seq
      : (after >= newestSeq ? Math.max(after, newestSeq) : after);
    return {
      ok: true,
      value: {
        events,
        cursor: lastSeq,
        nextCursor: lastSeq,
        afterCursor: lastSeq,
        oldestSeq,
        newestSeq,
        dropped,
        capacity: bound,
      },
    };
  }

  return {
    append,
    read,
    get size() { return size; },
    get oldestSeq() { return size > 0 ? ring[head].seq : null; },
    get newestSeq() { return size > 0 ? ring[(head + size - 1) % bound].seq : 0; },
    get dropped() { return dropped; },
    get capacity() { return bound; },
  };
}
