/**
 * One logic-analyzer session: transport pump, SKY1 control state machine,
 * Mode A burst capture, Mode B bounded streaming, fail-safe STOP, integrity
 * accounting, event ring and read/edge/measure views.
 *
 * Invariants:
 * - every START_BURST / START_STREAM sends a full CONFIG immediately first;
 * - all write commands are single-flight and never auto-retried;
 * - STOP is one-call fail-safe: it still attempts the device STOP when the
 *   session is dirty/write-blocked; a response timeout/disconnect leaves
 *   captureState=unknown and dirty=true until a read-only LA_STATUS reconciles;
 * - bad frames never enter the sample store;
 * - sample indices are exact; seconds only for TIM4 / calibrated external rate.
 */

import {
  LA_STATE,
  LA_STATE_NAMES,
  LA_WIDTH_16,
  LA_WIDTH_8,
  LOGIC_ERROR_CODES,
  LOGIC_LIMITS,
  LOGIC_SERIAL_PATTERN,
  SKY_OPCODES,
  SKY_STATUS,
  firmwareStatusError,
  logicError,
  logicOk,
} from './logic-contract.js';
import {
  LogicStreamParser,
  createSeqTracker,
  decodeControlStatus,
  decodeHelloCaps,
  decodeLaStatus,
  decodeSkylFrame,
  decodeStartResponseBody,
  decodeSky1Response,
} from './logic-codec.js';
import {
  build16BitPhaseRuns,
  buildIntegrity,
  buildTimeAxis,
  describeBreakPhases,
  extractEdges,
  getRateInfo,
  measureChannels,
  unpackSamples,
} from './logic-analysis.js';
import {
  createBurstStore,
  createLogicEventRing,
  createStreamRing,
} from './logic-stream.js';
import { SKY_ADAPTER, sideEffectsForWidth } from './logic-sky-adapter.js';

const readU16 = (bytes, offset) => (bytes[offset] | (bytes[offset + 1] << 8)) >>> 0;

const mod2 = (value) => ((value % 2) + 2) % 2;
const PHASE_UNKNOWN_REASON = 'phase-unknown';

function encodeCursor(captureId, generation, offsetBytes) {
  return Buffer.from(JSON.stringify({ v: 1, captureId, generation, offsetBytes }), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor === '') return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== 1) return null;
    if (typeof parsed.captureId !== 'string' || !Number.isInteger(parsed.generation) || !Number.isInteger(parsed.offsetBytes) || parsed.offsetBytes < 0) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parserDelta(current, base) {
  const diff = (key) => Math.max(0, (current[key] ?? 0) - (base[key] ?? 0));
  const badMagic = diff('badMagic');
  const badLength = diff('badLength');
  const badHeaderCrc = diff('badHeaderCrc');
  const shortFrames = diff('shortFrames');
  return {
    badMagic,
    badLength,
    badHeaderCrc,
    shortFrames,
    badFrames: badMagic + badLength + badHeaderCrc + shortFrames,
    badMagicBytes: diff('badMagicBytes'),
    resyncs: diff('resyncs'),
  };
}

/**
 * Parser-side loss between two counter snapshots becomes an explicit capture
 * discontinuity. Integrity counters keep their original definitions; resyncs
 * are tracked separately so badFrames is unchanged.
 */
function parserLossSince(before, after) {
  const delta = parserDelta(after ?? {}, before ?? {});
  const reasons = [];
  if (delta.badMagic > 0) reasons.push('bad-magic');
  if (delta.badLength > 0) reasons.push('bad-length');
  if (delta.badHeaderCrc > 0) reasons.push('bad-header-crc');
  if (delta.shortFrames > 0) reasons.push('short-frame');
  if (delta.badFrames > 0) reasons.push('bad-frame');
  if (delta.resyncs > 0) reasons.push('resync');
  return { ...delta, reasons };
}

function snapshotParserCounters(source) {
  return source !== null && typeof source === 'object' ? { ...source } : {};
}

function raceWithTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true, value: undefined });
    }, Math.max(1, timeoutMs));
    Promise.resolve(promise).then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut: false, value });
    }, (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut: false, error });
    });
  });
}

function mapValidity(logicErrorObject, { executed, outcome }) {
  return {
    ...logicErrorObject,
    ...(executed === undefined ? {} : { executed }),
    ...(outcome === undefined ? {} : { outcome }),
  };
}

function withReadEnvelope(result) {
  if (result !== null && typeof result === 'object' && result.ok === false
    && (result.executed === undefined || result.outcome === undefined)) {
    return {
      ...result,
      executed: result.executed ?? false,
      outcome: result.outcome ?? 'not-executed',
    };
  }
  return result;
}

function inferTransportOp(reason) {
  if (typeof reason !== 'string') return null;
  if (reason.startsWith('read-')) return 'read';
  if (reason.startsWith('write-')) return 'write';
  return null;
}

/**
 * Single whitelist mapper for structured transport fault details shared by
 * waiter errors, write-error wrapping and event records. Only bounded,
 * stable fields are forwarded; arbitrary error objects never leak through.
 */
function structuredTransportFault(error, {
  fallbackReason = null,
  defaultOp = null,
  forceFault = false,
  captureId = null,
  generation = null,
} = {}) {
  const source = error !== null && typeof error === 'object' ? error : {};
  const details = {};
  const reason = typeof source.reason === 'string' && source.reason !== ''
    ? source.reason
    : (typeof fallbackReason === 'string' && fallbackReason !== '' ? fallbackReason : null);
  if (reason !== null) details.reason = reason;
  if (source.activeTimeout === true) details.activeTimeout = true;
  if (source.transportBroken === true || forceFault) details.transportBroken = true;
  if (source.transportFault === true || forceFault) details.transportFault = true;
  let op = typeof source.op === 'string' && source.op !== '' ? source.op : null;
  if (op === null) op = inferTransportOp(reason);
  if (op === null && typeof defaultOp === 'string' && defaultOp !== '') op = defaultOp;
  if (op !== null) details.op = op;
  if (typeof source.captureId === 'string' && source.captureId !== '') details.captureId = source.captureId;
  if (Number.isSafeInteger(source.generation) && source.generation >= 0) details.generation = source.generation;
  if (typeof captureId === 'string' && captureId !== '') details.captureId = captureId;
  if (Number.isSafeInteger(generation)) details.generation = generation;
  return details;
}

export function releaseUnconfirmed(state) {
  return !!(state?.transportUnconfirmed || state?.nativeHandlesReclaimPending
    || state?.resourceReclaim === 'requires-process-restart');
}

export class LogicSession {
  #openReleaseUnconfirmed = false;
  #adapter;
  #transport;
  #parser = new LogicStreamParser();
  #events;
  #now;
  #timeouts;
  #calibratedExternalHz;
  #ringCapacityBytes;
  #readPollMs;
  #sessionId;
  #scope;
  #projectKey;
  #device;
  #leaseId;
  #revision = 0;
  #linkState = 'opening';
  #captureState = 'idle';
  #dirty = false;
  #writeBlocked = false;
  #closed = false;
  #closing = false;
  #generation = 0;
  #capture = null;
  #pendingStreamCapture = null;
  #burstCollector = null;
  #lastDeviceStatus = null;
  #firmware = null;
  #capabilities = null;
  #controlStatus = null;
  #lastConfig = null;
  #cmdSeq = 0;
  #writeChain = Promise.resolve();
  #closePromise = null;
  #waiters = new Map();
  #pumpTask = null;
  #drainWaiters = new Set();
  #unsubscribeData = null;
  #unsubscribeClose = null;
  #unsubscribeError = null;
  #lastError = null;
  #staleDataFrames = 0;
  #unexpectedBytes = 0;
  #lockOwnerId = null;
  #lockToken = null;
  #leaseReleased = false;

  constructor({
    sessionId,
    scope = null,
    projectKey = null,
    device,
    transport,
    adapter = SKY_ADAPTER,
    now = Date.now,
    commandTimeoutMs = LOGIC_LIMITS.commandTimeoutMs,
    handshakeTimeoutMs = LOGIC_LIMITS.handshakeTimeoutMs,
    startBurstTimeoutMs = LOGIC_LIMITS.startBurstTimeoutMs,
    stopTimeoutMs = LOGIC_LIMITS.stopTimeoutMs,
    readBurstTimeoutMs = LOGIC_LIMITS.readBurstTimeoutMs,
    closeTimeoutMs = LOGIC_LIMITS.closeTimeoutMs,
    ringCapacityBytes = LOGIC_LIMITS.defaultHostRingBytes,
    maxEvents = LOGIC_LIMITS.maxEventsRing,
    calibratedExternalHz = null,
    readPollMs = LOGIC_LIMITS.readPollMs,
  } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('LogicSession needs sessionId');
    if (device === null || typeof device !== 'object') throw new TypeError('LogicSession needs device');
    if (transport === null || typeof transport !== 'object') throw new TypeError('LogicSession needs transport');
    this.#sessionId = sessionId;
    this.#scope = scope;
    this.#projectKey = projectKey ?? (scope?.level === 'project' ? scope.projectKey : null);
    this.#device = device;
    this.#adapter = adapter;
    this.#transport = transport;
    this.#now = now;
    this.#timeouts = {
      command: commandTimeoutMs,
      handshake: handshakeTimeoutMs,
      startBurst: startBurstTimeoutMs,
      stop: stopTimeoutMs,
      readBurst: readBurstTimeoutMs,
      close: closeTimeoutMs,
    };
    this.#ringCapacityBytes = ringCapacityBytes;
    this.#calibratedExternalHz = calibratedExternalHz;
    this.#readPollMs = readPollMs;
    this.#events = createLogicEventRing({ capacity: maxEvents, now });
    this.#leaseId = `logic-lease-${sessionId}-${now().toString(36)}`;
  }

  get sessionId() { return this.#sessionId; }
  get deviceRef() { return this.#device.deviceRef; }
  get device() { return this.#device; }
  get projectKey() { return this.#projectKey; }
  get scope() { return this.#scope; }
  get leaseId() { return this.#leaseId; }
  get revision() { return this.#revision; }
  get linkState() { return this.#linkState; }
  get captureState() { return this.#captureState; }
  get dirty() { return this.#dirty; }
  get writeBlocked() { return this.#writeBlocked; }
  get closed() { return this.#closed || this.#closing; }
  get generation() { return this.#generation; }
  get currentCapture() { return this.#capture; }
  get lastDeviceStatus() { return this.#lastDeviceStatus; }
  get firmware() { return this.#firmware; }
  get capabilities() { return this.#capabilities; }
  get controlStatus() { return this.#controlStatus; }
  get lastConfig() { return this.#lastConfig; }
  get eventRing() { return this.#events; }
  get lockToken() { return this.#lockToken; }
  get lockOwnerId() { return this.#lockOwnerId; }
  get leaseReleased() { return this.#leaseReleased; }
  get transport() { return this.#transport; }

  attachLock({ ownerId, token } = {}) {
    this.#lockOwnerId = ownerId ?? null;
    this.#lockToken = token ?? null;
  }

  markLeaseReleased() {
    this.#leaseReleased = true;
  }

  #appendEvent(type, data = {}) {
    try {
      return this.#events.append(type, data, {
        captureId: this.#capture?.captureId ?? null,
        generation: this.#generation,
      });
    } catch {
      return null;
    }
  }

  #parserSnapshot() {
    return this.#parser.counters;
  }

  #markUnknown(reason, { disconnect = false, activeTimeout = false, fault = null } = {}) {
    this.#captureState = 'unknown';
    this.#dirty = true;
    this.#writeBlocked = true;
    if (disconnect) this.#linkState = 'disconnected';
    if (this.#capture !== null && this.#capture.final !== true) {
      this.#capture.stopUnknown = true;
      this.#capture.unknownReason = reason;
    }
    this.#appendEvent('capture_unknown', {
      reason,
      captureState: 'unknown',
      dirty: true,
      ...(activeTimeout ? { activeTimeout: true } : {}),
      ...(fault?.transportBroken === true ? { transportBroken: true } : {}),
      ...(fault?.transportFault === true ? { transportFault: true } : {}),
      ...(fault?.op === undefined ? {} : { op: fault.op }),
    });
  }

  #unsubscribeAll() {
    try { this.#unsubscribeData?.(); } catch { /* best effort */ }
    try { this.#unsubscribeClose?.(); } catch { /* best effort */ }
    try { this.#unsubscribeError?.(); } catch { /* best effort */ }
    this.#unsubscribeData = null;
    this.#unsubscribeClose = null;
    this.#unsubscribeError = null;
  }

  #isTransportFault(error) {
    return error?.transportFault === true
      || error?.transportBroken === true
      || error?.activeTimeout === true
      || error?.code === 'LOGIC_DISCONNECTED';
  }

  #handleDisconnect(error) {
    if (this.#closed) return;
    if (this.#linkState === 'disconnected' || this.#linkState === 'closed' || this.#linkState === 'closing') return;
    this.#lastError = error instanceof Error ? error.message : String(error ?? 'disconnected');
    const active = this.#capture !== null && this.#capture.final !== true;
    const pending = this.#pendingStreamCapture !== null;
    const isFault = this.#isTransportFault(error);
    const activeTimeout = error?.activeTimeout === true;
    const faultFields = structuredTransportFault(error, {
      fallbackReason: null,
      forceFault: isFault,
      captureId: this.#capture?.captureId ?? null,
      generation: this.#generation,
    });
    const disconnectReason = typeof faultFields.reason === 'string' ? faultFields.reason : 'disconnected';
    this.#linkState = 'disconnected';
    if (active || pending || this.#burstCollector !== null) {
      this.#markUnknown(disconnectReason, { disconnect: true, activeTimeout, fault: faultFields });
    } else {
      this.#writeBlocked = true;
      this.#appendEvent('session_disconnected', {
        ...faultFields,
        reason: typeof faultFields.reason === 'string' ? faultFields.reason : 'transport-disconnected',
        ...(activeTimeout ? { activeTimeout: true } : {}),
      });
    }
    this.#failAllWaiters({
      kind: 'disconnected',
      error: logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'logic transport disconnected', {
        reason: disconnectReason,
        ...faultFields,
      }),
    });
    this.#failBurstCollector({ kind: 'disconnected' });
  }

  #failAllWaiters(result) {
    for (const check of this.#drainWaiters) check();
    for (const [key, waiter] of this.#waiters) {
      clearTimeout(waiter.timer);
      this.#waiters.delete(key);
      waiter.resolve(result);
    }
  }

  #failBurstCollector(result) {
    if (this.#burstCollector === null) return;
    const collector = this.#burstCollector;
    this.#burstCollector = null;
    clearTimeout(collector.timer);
    collector.resolve(result);
  }

  #startPump() {
    const onClose = typeof this.#transport.onClose === 'function'
      ? this.#transport.onClose
      : (typeof this.#transport.on === 'function' ? null : null);
    if (onClose !== null) {
      this.#unsubscribeClose = this.#transport.onClose((reason) => this.#handleDisconnect(reason));
    } else if (typeof this.#transport.on === 'function') {
      this.#transport.on('close', (reason) => this.#handleDisconnect(reason));
      this.#transport.on('error', (error) => this.#handleDisconnect(error));
    }
    if (typeof this.#transport.onError === 'function') {
      this.#unsubscribeError = this.#transport.onError((error) => this.#handleDisconnect(error));
    }
    if (typeof this.#transport.read === 'function') {
      this.#pumpTask = this.#pumpLoop();
      this.#pumpTask.catch(() => {});
    } else if (typeof this.#transport.onData === 'function') {
      this.#unsubscribeData = this.#transport.onData((chunk) => this.#ingestChunk(chunk));
    }
  }

  async #pumpLoop() {
    const pollMs = Number.isFinite(Number(this.#readPollMs))
      ? Math.max(1, Math.trunc(Number(this.#readPollMs)))
      : LOGIC_LIMITS.readPollMs;
    const initialIdleMs = 1;
    let idleDelayMs = initialIdleMs;
    const waitIdle = async () => {
      await new Promise((resolve) => setTimeout(resolve, idleDelayMs));
      idleDelayMs = Math.min(4, pollMs, idleDelayMs * 2);
    };
    while (!this.#closed && this.#linkState === 'open') {
      let chunk;
      try {
        chunk = await this.#transport.read({ timeoutMs: pollMs });
      } catch (error) {
        if (this.#closed || this.#linkState !== 'open') break;
        if (this.#isTransportFault(error)) {
          this.#handleDisconnect(error);
          break;
        }
        if (error?.code === 'ETIMEDOUT' || error?.code === 'LOGIC_READ_TIMEOUT' || error?.timeout === true) {
          await waitIdle();
          continue;
        }
        this.#handleDisconnect(error);
        break;
      }
      if (this.#closed || this.#linkState !== 'open') break;
      if (chunk !== null && chunk !== undefined && chunk.length > 0) {
        idleDelayMs = initialIdleMs;
        try {
          this.#ingestChunk(chunk);
        } catch (error) {
          this.#lastError = error instanceof Error ? error.message : String(error);
          this.#appendEvent('protocol-error', { reason: 'ingest-exception', detail: this.#lastError });
        }
      } else {
        await waitIdle();
      }
    }
  }

  #ingestChunk(chunk) {
    const before = this.#parserSnapshot();
    const events = this.#parser.feed(chunk);
    const after = this.#parserSnapshot();
    const delta = parserDelta(after, before);
    if (delta.badFrames > 0) {
      this.#appendEvent('protocol-error', {
        badMagic: delta.badMagic,
        badLength: delta.badLength,
        badHeaderCrc: delta.badHeaderCrc,
        shortFrames: delta.shortFrames,
        badFrames: delta.badFrames,
        resyncs: delta.resyncs,
      });
    }
    for (const event of events) {
      if (event.type === 'sky1') this.#handleControlFrame(event);
      else if (event.type === 'skyl') this.#handleDataFrame(event);
    }
    for (const check of this.#drainWaiters) check();
  }

  #isCurrentCapture(capture) {
    return !capture.final && this.#capture === capture && this.#generation === capture.generation;
  }

  // Only the existing pump reads USB IN. Wake on parsed chunks or link loss,
  // and bound missing data by both the drain budget and the STOP deadline.
  async #waitForStreamTail(capture, needsData, deadline) {
    const pending = () => this.#linkState === 'open' && this.#isCurrentCapture(capture) && needsData();
    const remaining = deadline - Date.now();
    if (!pending() || remaining <= 0) return;
    await new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.#drainWaiters.delete(check);
        resolve();
      };
      const check = () => { if (!pending()) finish(); };
      const timer = setTimeout(finish, remaining);
      this.#drainWaiters.add(check);
    });
  }

  #handleControlFrame(event) {
    if (event.kind !== 2) return;
    let decoded;
    try {
      decoded = decodeSky1Response(event.frame);
    } catch {
      return;
    }
    if (decoded.ok !== true) return;
    const key = `${decoded.opcode}:${decoded.seq >>> 0}`;
    const waiter = this.#waiters.get(key);
    if (waiter === undefined) {
      return;
    }
    clearTimeout(waiter.timer);
    this.#waiters.delete(key);
    waiter.resolve({
      kind: 'response',
      opcode: decoded.opcode,
      seq: decoded.seq,
      status: decoded.status,
      statusName: decoded.statusName,
      body: decoded.body,
      frame: decoded.frame,
    });
  }

  #handleDataFrame(event) {
    if (event.ok !== true) return;
    const payload = event.payload;
    const parserCounters = event.parserCounters ?? this.#parserSnapshot();
    // Burst READ_BURST collector.
    if (this.#burstCollector !== null) {
      const collector = this.#burstCollector;
      const capture = this.#capture;
      const observed = collector.seqTracker.observe(event.seq);
      const breakReasons = [];
      if (capture !== null) {
        breakReasons.push(...parserLossSince(capture.lastParserCounters, parserCounters).reasons);
      }
      if (observed.gap) breakReasons.push('seq-gap');
      if (breakReasons.length > 0) collector.store.addBreak(collector.receivedBytes, breakReasons);
      if (capture !== null) capture.lastParserCounters = snapshotParserCounters(parserCounters);
      collector.receivedBytes += payload.length;
      collector.store.append(payload);
      if (observed.gap) {
        this.#appendEvent('seq-gap', {
          captureId: collector.captureId,
          generation: collector.generation,
          previousSeq: observed.event.previousSeq,
          seq: observed.event.seq,
          expectedSeq: observed.event.expectedSeq,
          classification: observed.event.classification,
          missingFrames: observed.event.missingFrames,
          missingFramesDefinite: observed.event.missingFramesDefinite,
          wrapAmbiguous: observed.event.wrapAmbiguous,
          ambiguous: observed.event.ambiguous,
          ambiguity: observed.event.ambiguity,
          legacyGapFrames: observed.event.legacyGapFrames,
          legacyGapFramesMeaning: observed.event.legacyGapFramesMeaning,
          forwardAdvanceFrames: observed.event.forwardAdvanceFrames,
          backwardAdvanceFrames: observed.event.backwardAdvanceFrames,
        });
      }
      if (collector.expected !== null && collector.receivedBytes >= collector.expected) {
        const done = this.#burstCollector;
        this.#burstCollector = null;
        clearTimeout(done.timer);
        done.resolve({ kind: 'complete', receivedBytes: done.receivedBytes, seqStats: done.seqTracker.stats(), storeStats: done.store.stats() });
      }
      return;
    }
    const target = this.#pendingStreamCapture ?? (this.#capture !== null && this.#capture.mode === 'stream' && this.#capture.final !== true ? this.#capture : null);
    if (target === null) {
      this.#staleDataFrames += 1;
      this.#unexpectedBytes += payload.length;
      return;
    }
    const beforeStats = target.store.stats();
    const observed = target.seqTracker.observe(event.seq);
    const breakReasons = parserLossSince(target.lastParserCounters, parserCounters).reasons;
    if (observed.gap) breakReasons.push('seq-gap');
    if (breakReasons.length > 0) target.store.addBreak(beforeStats.newestOffset, breakReasons);
    target.lastParserCounters = snapshotParserCounters(parserCounters);
    target.receivedBytes += payload.length;
    target.store.append(payload);
    const afterStats = target.store.stats();
    if (afterStats.overwrittenBytes > beforeStats.overwrittenBytes) {
      this.#appendEvent('host-ring-overwritten', {
        captureId: target.captureId,
        generation: target.generation,
        overwrittenBytes: afterStats.overwrittenBytes,
        bufferedBytes: afterStats.bufferedBytes,
        capacityBytes: afterStats.capacityBytes,
      });
    }
    if (observed.gap) {
      this.#appendEvent('seq-gap', {
        captureId: target.captureId,
        generation: target.generation,
        previousSeq: observed.event.previousSeq,
        seq: observed.event.seq,
        expectedSeq: observed.event.expectedSeq,
        classification: observed.event.classification,
        missingFrames: observed.event.missingFrames,
        missingFramesDefinite: observed.event.missingFramesDefinite,
        wrapAmbiguous: observed.event.wrapAmbiguous,
        ambiguous: observed.event.ambiguous,
        ambiguity: observed.event.ambiguity,
        legacyGapFrames: observed.event.legacyGapFrames,
        legacyGapFramesMeaning: observed.event.legacyGapFramesMeaning,
        forwardAdvanceFrames: observed.event.forwardAdvanceFrames,
        backwardAdvanceFrames: observed.event.backwardAdvanceFrames,
      });
    }
  }

  #withWriteLock(task) {
    const run = this.#writeChain.then(task, task);
    this.#writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async #sendLocked({ opcode, payload = new Uint8Array(0), timeoutMs, allowClosing = false }) {
    if (((this.#closed || this.#closing) && !allowClosing) || this.#linkState === 'closed') {
      return { kind: 'not-open', error: logicError(LOGIC_ERROR_CODES.NOT_OPEN, 'logic session is closed', { reason: 'closed' }) };
    }
    if (this.#linkState !== 'open') {
      return { kind: 'disconnected', error: logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'logic transport is not connected', { reason: 'disconnected' }) };
    }
    const seq = (this.#cmdSeq + 1) >>> 0;
    this.#cmdSeq = seq;
    const frame = this.#adapter.buildRequest(opcode, seq, payload);
    const key = `${opcode}:${seq}`;
    let resolveWaiter;
    const promise = new Promise((resolve) => { resolveWaiter = resolve; });
    const timer = setTimeout(() => {
      if (this.#waiters.get(key) !== undefined) {
        this.#waiters.delete(key);
        resolveWaiter({ kind: 'timeout' });
      }
    }, Math.max(1, timeoutMs));
    this.#waiters.set(key, { resolve: resolveWaiter, timer, opcode, seq });
    const writeController = new AbortController();
    const writeFailure = (async () => {
      if (typeof this.#transport.write !== 'function') throw new Error('transport has no write()');
      return this.#transport.write(frame, { timeoutMs, signal: writeController.signal });
    })().then(() => null, (error) => error ?? new Error('logic transport write failed'));
    const result = await Promise.race([
      promise,
      writeFailure.then((error) => (error === null ? new Promise(() => {}) : { kind: 'write-error', error })),
    ]);
    if (result.kind !== 'response' && result.kind !== 'write-error') {
      writeController.abort();
    }
    if (result.kind === 'write-error') {
      clearTimeout(timer);
      this.#waiters.delete(key);
      this.#lastError = result.error instanceof Error ? result.error.message : String(result.error ?? 'write failed');
      const captureId = this.#capture?.captureId ?? null;
      const generation = this.#generation;
      if (this.#isTransportFault(result.error)) {
        const faultFields = structuredTransportFault(result.error, {
          fallbackReason: 'disconnected',
          defaultOp: 'write',
          forceFault: true,
          captureId,
          generation,
        });
        this.#handleDisconnect(result.error);
        return {
          kind: 'disconnected',
          error: logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'logic transport disconnected while writing', {
            ...faultFields,
            reason: typeof faultFields.reason === 'string' ? faultFields.reason : 'disconnected',
            detail: this.#lastError,
          }),
        };
      }
      if (result.error?.timeout === true || result.error?.code === 'LOGIC_WRITE_TIMEOUT') {
        return { kind: 'timeout', writeTimeout: true };
      }
      const faultFields = structuredTransportFault(result.error, {
        fallbackReason: 'write-error',
        defaultOp: 'write',
        captureId,
        generation,
      });
      if (this.#capture !== null && this.#capture.final !== true) {
        this.#markUnknown('write-error', { fault: faultFields });
      }
      return {
        kind: 'write-error',
        error: logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'logic transport write failed', {
          ...faultFields,
          reason: typeof faultFields.reason === 'string' ? faultFields.reason : 'write-error',
          detail: this.#lastError,
        }),
      };
    }
    clearTimeout(timer);
    this.#waiters.delete(key);
    if (result.kind === 'timeout') {
      return { kind: 'timeout' };
    }
    return result;
  }

  #responseStatus(result, opcode, { timeoutMs, client = null } = {}) {
    if (result.kind === 'response') return result;
    if (result.kind === 'timeout') {
      const active = this.#capture !== null && this.#capture.final !== true;
      if (active || opcode === SKY_OPCODES.LA_START_BURST || opcode === SKY_OPCODES.LA_START_STREAM || opcode === SKY_OPCODES.LA_STOP) {
        this.#markUnknown('command-timeout');
      }
      this.#appendEvent('timeout', { opcode, captureState: this.#captureState, dirty: this.#dirty });
      return {
        kind: 'timeout',
        error: logicError(LOGIC_ERROR_CODES.TIMEOUT, `logic command timed out after ${timeoutMs}ms`, {
          reason: 'command-timeout',
          opcode,
          captureState: this.#captureState,
          dirty: this.#dirty,
        }),
        executed: opcode !== SKY_OPCODES.LA_STATUS,
        outcome: 'unknown',
      };
    }
    if (result.kind === 'disconnected') {
      return {
        kind: 'disconnected',
        error: result.error ?? logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'logic transport disconnected'),
        executed: opcode !== SKY_OPCODES.LA_STATUS,
        outcome: 'unknown',
      };
    }
    if (result.kind === 'not-open') {
      return { kind: 'not-open', error: result.error, executed: false, outcome: 'not-executed' };
    }
    return {
      kind: 'write-error',
      error: result.error ?? logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'logic transport write failed'),
      executed: false,
      outcome: 'unknown',
    };
  }

  async #command({ opcode, payload, timeoutMs, client = null, authorize }) {
    const denied = authorize?.();
    if (denied) return { kind: 'denied', error: denied, executed: false, outcome: 'not-executed' };
    const result = await this.#sendLocked({ opcode, payload, timeoutMs });
    const failure = this.#responseStatus(result, opcode, { timeoutMs, client });
    if (failure.kind !== 'response') return failure;
    return result;
  }

  async initialize({ client = null, authorize } = {}) {
    if (this.#linkState !== 'opening') {
      return logicError(LOGIC_ERROR_CODES.BUSY, 'logic session was already initialized', { reason: 'already-initialized' });
    }
    try {
      if (typeof this.#transport.open === 'function') await this.#transport.open();
    } catch (error) {
      this.#openReleaseUnconfirmed = releaseUnconfirmed(error);
      this.#linkState = 'disconnected';
      return mapValidity(logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'failed to open logic transport', {
        reason: 'transport-open-failed',
        detail: error instanceof Error ? error.message : String(error),
      }), { executed: false, outcome: 'not-executed' });
    }
    const denied = authorize?.();
    if (denied) {
      await this.#abortInitialization();
      return denied;
    }
    this.#linkState = 'open';
    this.#startPump();
    try {
      const hello = await this.#withWriteLock(() => this.#command({
        opcode: SKY_OPCODES.HELLO,
        timeoutMs: this.#timeouts.handshake, authorize,
      }));
      if (hello.kind !== 'response') {
        await this.#abortInitialization();
        return mapValidity(hello.error ?? logicError(LOGIC_ERROR_CODES.TIMEOUT, 'HELLO handshake failed'), {
          executed: hello.executed ?? true,
          outcome: hello.outcome ?? 'unknown',
        });
      }
      if (hello.status !== SKY_STATUS.OK) {
        await this.#abortInitialization();
        return mapValidity(firmwareStatusError(SKY_OPCODES.HELLO, hello.status, { reason: 'handshake-failed' }), {
          executed: true,
          outcome: 'failed',
        });
      }
      const decodedHello = decodeHelloCaps(hello.body);
      if (decodedHello === null) {
        await this.#abortInitialization();
        return mapValidity(logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'HELLO response body is not 20 bytes', {
          reason: 'short-hello',
        }), { executed: true, outcome: 'failed' });
      }
      this.#firmware = decodedHello;
      const caps = await this.#withWriteLock(() => this.#command({
        opcode: SKY_OPCODES.CAPABILITIES,
        timeoutMs: this.#timeouts.handshake, authorize,
      }));
      if (caps.kind !== 'response' || caps.status !== SKY_STATUS.OK) {
        await this.#abortInitialization();
        if (caps.kind !== 'response') return mapValidity(caps.error ?? logicError(LOGIC_ERROR_CODES.TIMEOUT, 'CAPABILITIES handshake failed'));
        return mapValidity(firmwareStatusError(SKY_OPCODES.CAPABILITIES, caps.status), { executed: true, outcome: 'failed' });
      }
      const decodedCaps = decodeHelloCaps(caps.body);
      if (decodedCaps === null) {
        await this.#abortInitialization();
        return mapValidity(logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'CAPABILITIES response body is not 20 bytes', {
          reason: 'short-capabilities',
        }), { executed: true, outcome: 'failed' });
      }
      this.#capabilities = decodedCaps;
      const status = await this.#withWriteLock(() => this.#command({
        opcode: SKY_OPCODES.STATUS,
        timeoutMs: this.#timeouts.handshake, authorize,
      }));
      if (status.kind !== 'response' || status.status !== SKY_STATUS.OK) {
        await this.#abortInitialization();
        if (status.kind !== 'response') return mapValidity(status.error ?? logicError(LOGIC_ERROR_CODES.TIMEOUT, 'STATUS handshake failed'));
        return mapValidity(firmwareStatusError(SKY_OPCODES.STATUS, status.status), { executed: true, outcome: 'failed' });
      }
      const decodedStatus = decodeControlStatus(status.body);
      if (decodedStatus === null) {
        await this.#abortInitialization();
        return mapValidity(logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'STATUS response body is not 16 bytes', {
          reason: 'short-status',
        }), { executed: true, outcome: 'failed' });
      }
      this.#controlStatus = decodedStatus;
      this.#captureState = 'idle';
      this.#dirty = false;
      this.#writeBlocked = false;
      this.#appendEvent('session.opened', {
        sessionId: this.#sessionId,
        deviceRef: this.#device.deviceRef,
        firmware: this.#firmware,
        capabilities: this.#capabilities,
        controlStatus: this.#controlStatus,
      });
      return logicOk(this.#snapshotValue({ client }));
    } catch (error) {
      await this.#abortInitialization();
      return mapValidity(logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'logic handshake failed', {
        reason: 'handshake-exception',
        detail: error instanceof Error ? error.message : String(error),
      }), { executed: true, outcome: 'unknown' });
    }
  }

  async #abortInitialization() {
    await this.close();
  }

  #captureSummary(capture, extra = {}) {
    if (capture === null) return null;
    const stats = capture.store.stats();
    const status = capture.finalStatus ?? capture.status;
    const rate = getRateInfo(status ?? capture.config, { calibratedExternalHz: this.#calibratedExternalHz });
    const timeAxis = buildTimeAxis(status ?? {}, {
      calibratedExternalHz: this.#calibratedExternalHz,
      hostDurationMs: capture.finalizedAt !== null ? Math.max(0, capture.finalizedAt - capture.createdAt) : null,
    });
    const sampleBytes = capture.config.width === LA_WIDTH_16 ? 2 : 1;
    const rawBreaks = typeof capture.store.breaks === 'function' ? capture.store.breaks() : [];
    const phaseEntries = capture.config.width === LA_WIDTH_16
      ? describeBreakPhases(rawBreaks, { width: LA_WIDTH_16 })
      : null;
    const breaks = rawBreaks.map((entry, index) => {
      const phase = phaseEntries === null ? null : phaseEntries[index];
      const reasons = [...entry.reasons];
      if (phase !== null && phase.phaseUnknown === true && !reasons.includes(PHASE_UNKNOWN_REASON)) {
        reasons.push(PHASE_UNKNOWN_REASON);
      }
      return {
        offsetBytes: entry.offsetBytes,
        offsetSamples: Math.floor(entry.offsetBytes / sampleBytes),
        aligned: entry.offsetBytes % sampleBytes === 0,
        reason: entry.reason,
        reasons,
        ...(phase === null ? {} : {
          phase: phase.phase,
          phaseUnknown: phase.phaseUnknown === true,
          ...(phase.phaseSource === undefined ? {} : { phaseSource: phase.phaseSource }),
          ...(phase.postPhase === undefined ? {} : { postPhase: phase.postPhase }),
          ...(Number.isInteger(phase.lostByteCount) ? { lostByteCount: phase.lostByteCount } : {}),
          ...(phase.anchor === undefined ? {} : { anchor: phase.anchor }),
        }),
        ...(entry.overflow === true
          ? {
            overflow: true,
            taintToEnd: entry.taintToEnd === true,
            ...(Number.isInteger(entry.droppedBreaks) ? { droppedBreaks: entry.droppedBreaks } : {}),
          }
          : {}),
      };
    });
    return {
      sessionId: this.#sessionId,
      captureId: capture.captureId,
      generation: capture.generation,
      mode: capture.mode,
      captureState: capture.captureState,
      final: capture.final === true,
      createdAt: capture.createdAt,
      finalizedAt: capture.finalizedAt,
      config: capture.config,
      status: status ?? null,
      complete: capture.complete === true,
      integrity: capture.integrity ?? null,
      bytesCaptured: status?.bytes_captured ?? 0,
      samplesCaptured: status?.samples_captured ?? 0,
      bytesReceived: capture.receivedBytes,
      expectedBytes: capture.expectedBytes,
      totalBytes: stats.totalBytes,
      bufferedBytes: stats.bufferedBytes,
      oldestOffset: stats.oldestOffset,
      hostRingOverwritten: stats.overwrittenBytes,
      ...(phaseEntries === null ? {} : { phaseUnknown: phaseEntries.some((entry) => entry.phaseUnknown === true) }),
      breaks,
      breakCount: stats.breakCount ?? breaks.length,
      breaksDropped: stats.breaksDropped ?? 0,
      breaksOverflow: stats.breaksOverflow === true,
      ...(stats.firstDroppedOffsetBytes === undefined ? {} : { firstDroppedOffsetBytes: stats.firstDroppedOffsetBytes }),
      sampleCount: capture.config.width === LA_WIDTH_16
        ? Math.floor(stats.bufferedBytes / 2)
        : stats.bufferedBytes,
      width: capture.config.width,
      rate,
      timeAxis,
      sideEffects: sideEffectsForWidth(capture.config.width),
      ...extra,
    };
  }

  #snapshotValue(extra = {}) {
    const baseStatus = this.#lastDeviceStatus;
    const capture = this.#capture;
    return {
      sessionId: this.#sessionId,
      deviceRef: this.#device.deviceRef,
      stableId: this.#device.stableId,
      serialNumber: this.#device.serialNumber,
      profile: this.#device.profile,
      interfacePath: this.#device.path,
      if5Path: this.#device.if5Path,
      if0Path: this.#device.if0Path,
      cdcParent: this.#device.cdcParent,
      vendorId: this.#device.vendorId,
      productId: this.#device.productId,
      interfaceNumber: this.#device.interfaceNumber,
      interfaceClass: this.#device.interfaceClass,
      endpoints: this.#device.endpoints,
      leaseId: this.#leaseId,
      revision: this.#revision,
      linkState: this.#linkState,
      captureState: this.#captureState,
      dirty: this.#dirty,
      writeBlocked: this.#writeBlocked,
      lastConfig: this.#lastConfig,
      lastDeviceStatus: baseStatus,
      firmware: this.#firmware,
      capabilities: this.#capabilities,
      controlStatus: this.#controlStatus,
      capture: capture === null ? null : this.#captureSummary(capture),
      latestCaptureId: capture?.captureId ?? null,
      generation: this.#generation,
      events: this.#events.stats(),
      transportStats: {
        staleDataFrames: this.#staleDataFrames,
        unexpectedBytes: this.#unexpectedBytes,
      },
      ...extra,
    };
  }

  snapshot() {
    return this.#snapshotValue();
  }

  #requireOpen() {
    if (this.#closed || this.#closing || this.#linkState === 'closed') {
      return logicError(LOGIC_ERROR_CODES.NOT_OPEN, 'logic session is closed', { reason: 'closed' });
    }
    if (this.#linkState !== 'open') {
      return logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'logic transport is disconnected', { reason: 'disconnected' });
    }
    return null;
  }

  #requireWritableControl() {
    const openProblem = this.#requireOpen();
    if (openProblem !== null) return openProblem;
    if (this.#dirty) {
      return logicError(LOGIC_ERROR_CODES.STATE_UNKNOWN, 'capture state is unknown/dirty; reconcile with read-only STATUS before writing', {
        reason: 'state-unknown-dirty',
        captureState: this.#captureState,
        dirty: true,
      });
    }
    if (this.#captureState === 'streaming' || this.#captureState === 'burst_running') {
      return logicError(LOGIC_ERROR_CODES.BUSY, 'a capture is already running', {
        reason: 'capture-active',
        captureState: this.#captureState,
      });
    }
    return null;
  }

  #configFromParams(config, { required = true } = {}) {
    if (config !== undefined && config !== null) {
      const checked = this.#adapter.validateConfig(config);
      if (checked.ok !== true) {
        return {
          error: logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `invalid logic config: ${checked.message}`, {
            reason: checked.reason,
          }),
        };
      }
      return { config: checked.config, sideEffects: sideEffectsForWidth(checked.config.width) };
    }
    if (this.#lastConfig !== null) {
      return { config: this.#lastConfig, sideEffects: sideEffectsForWidth(this.#lastConfig.width) };
    }
    if (required) {
      return {
        error: logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'config is required (width, clkSrc, sampleCount)', {
          reason: 'missing-config',
        }),
      };
    }
    return { config: null, sideEffects: null };
  }

  async #sendConfigLocked(config, client = null, authorize) {
    const framePayload = this.#adapter.encodeConfig(config);
    const result = await this.#command({
      opcode: SKY_OPCODES.LA_CONFIG, authorize,
      payload: framePayload,
      timeoutMs: this.#timeouts.command,
      client,
    });
    if (result.kind !== 'response') {
      return {
        ok: false,
        ...result.error,
        executed: result.executed ?? true,
        outcome: result.outcome ?? 'unknown',
      };
    }
    if (result.status !== SKY_STATUS.OK) {
      const error = firmwareStatusError(SKY_OPCODES.LA_CONFIG, result.status, {
        reason: result.status === SKY_STATUS.BAD_REQUEST ? 'config-rejected' : undefined,
      });
      return { ok: false, ...error, executed: true, outcome: 'failed', firmwareStatus: result.status };
    }
    this.#lastConfig = config;
    return { ok: true };
  }

  async config(configParams, { client = null, authorize } = {}) {
    const problem = this.#requireWritableControl();
    if (problem !== null) return mapValidity(problem, { executed: false, outcome: 'not-executed' });
    const selected = this.#configFromParams(configParams, { required: true });
    if (selected.error !== undefined) {
      return mapValidity(selected.error, { executed: false, outcome: 'not-executed' });
    }
    return this.#withWriteLock(async () => {
      const sent = await this.#sendConfigLocked(selected.config, client, authorize);
      if (sent.ok !== true) return sent;
      this.#revision += 1;
      const sideEffects = selected.sideEffects;
      this.#appendEvent('config_applied', {
        config: selected.config,
        revision: this.#revision,
        sideEffects,
      });
      return logicOk({
        ...this.#snapshotValue({ client }),
        configured: true,
        config: selected.config,
        sideEffects,
        revision: this.#revision,
      });
    });
  }

  async #performReadBurstLocked({
    capture,
    offset,
    len,
    capturedBytes,
    state,
    timeoutMs,
    client = null,
  }) {
    const plan = this.#adapter.readBurstPlan({
      offset,
      len,
      width: capture.config.width,
      state,
      capturedBytes,
    });
    if (plan.ok !== true) return plan;
    const collector = {
      captureId: capture.captureId,
      generation: capture.generation,
      store: createBurstStore({ maxBytes: Math.max(plan.expectedTotal, 1) }),
      seqTracker: createSeqTracker(),
      expected: null,
      receivedBytes: 0,
      timer: null,
      resolve: null,
    };
    const promise = new Promise((resolve) => { collector.resolve = resolve; });
    collector.timer = setTimeout(() => {
      if (this.#burstCollector === collector) {
        this.#burstCollector = null;
        collector.resolve({ kind: 'timeout' });
      }
    }, Math.max(1, timeoutMs));
    this.#burstCollector = collector;
    const payload = this.#adapter.encodeReadBurst(offset, len);
    const request = await this.#sendLocked({
      opcode: SKY_OPCODES.LA_READ_BURST,
      payload,
      timeoutMs,
    });
    if (request.kind !== 'response') {
      this.#burstCollector = null;
      clearTimeout(collector.timer);
      const failure = this.#responseStatus(request, SKY_OPCODES.LA_READ_BURST, { timeoutMs, client });
      if (failure.error === undefined) {
        return mapValidity(logicError(LOGIC_ERROR_CODES.TIMEOUT, 'READ_BURST failed'), {
          executed: failure.executed ?? true,
          outcome: failure.outcome ?? 'unknown',
        });
      }
      return mapValidity(failure.error, {
        executed: failure.executed ?? true,
        outcome: failure.outcome ?? 'unknown',
      });
    }
    if (request.status !== SKY_STATUS.OK) {
      this.#burstCollector = null;
      clearTimeout(collector.timer);
      return firmwareStatusError(SKY_OPCODES.LA_READ_BURST, request.status, { reason: 'read-rejected' });
    }
    const classified = this.#adapter.classifyReadBurstResult({
      status: request.status,
      body: request.body,
      offset,
      len,
      capturedBytes,
    });
    if (classified.ok !== true) {
      this.#burstCollector = null;
      clearTimeout(collector.timer);
      return logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'READ_BURST response body is inconsistent', {
        reason: classified.reason,
        offset,
        len,
        capturedBytes,
      }, { executed: true, outcome: 'failed' });
    }
    collector.expected = classified.total;
    if (collector.expected === 0 || collector.receivedBytes >= collector.expected) {
      if (this.#burstCollector === collector) this.#burstCollector = null;
      clearTimeout(collector.timer);
      // If expected===0 there are no SKYL frames to wait for.
      if (collector.expected === 0) {
        return {
          ok: true,
          offset,
          len,
          total: classified.total,
          truncated: classified.truncated,
          truncatedBytes: classified.truncatedBytes,
          reserved: classified.reserved,
          bytes: collector.store.allBytes(),
          store: collector.store,
          seqStats: collector.seqTracker.stats(),
          receivedBytes: collector.receivedBytes,
        };
      }
    }
    // The completion may have raced ahead of the classified response; wait only
    // if the collector has not already been resolved/cleared.
    let completion;
    if (collector.receivedBytes >= collector.expected) {
      if (this.#burstCollector === collector) this.#burstCollector = null;
      clearTimeout(collector.timer);
      completion = { kind: 'complete' };
    } else {
      completion = await promise;
    }
    if (completion.kind !== 'complete') {
      this.#burstCollector = null;
      clearTimeout(collector.timer);
      if (completion.kind === 'timeout') {
        this.#markUnknown('read-burst-timeout');
        return logicError(LOGIC_ERROR_CODES.TIMEOUT, `READ_BURST SKYL data timed out after ${timeoutMs}ms`, {
          reason: 'read-burst-timeout',
          offset,
          len,
          expectedTotal: classified.total,
          receivedBytes: collector.receivedBytes,
          captureState: this.#captureState,
          dirty: true,
        }, { executed: true, outcome: 'unknown' });
      }
      this.#markUnknown('read-burst-disconnected');
      return logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'logic transport disconnected while reading burst data', {
        reason: 'read-burst-disconnected',
        receivedBytes: collector.receivedBytes,
      }, { executed: true, outcome: 'unknown' });
    }
    return {
      ok: true,
      offset,
      len,
      total: classified.total,
      truncated: classified.truncated,
      truncatedBytes: classified.truncatedBytes,
      reserved: classified.reserved,
      bytes: collector.store.allBytes(),
      store: collector.store,
      seqStats: collector.seqTracker.stats(),
      receivedBytes: collector.receivedBytes,
    };
  }

  #captureHostCounters(capture) {
    const parserDiff = parserDelta(this.#parserSnapshot(), capture.parserBaseline);
    const seqStats = capture.mode === 'burst' && capture.readSeqStats !== null
      ? capture.readSeqStats
      : capture.seqTracker.stats();
    const storeStats = capture.store.stats();
    const oddSampleBytes = capture.config.width === LA_WIDTH_16 && capture.readTruncatedBytes === 0
      ? (capture.receivedBytes % 2)
      : 0;
    const truncatedBytes = capture.readTruncatedBytes + oddSampleBytes + (storeStats.overflowBytes ?? 0);
    const classificationCounts = seqStats.classificationCounts
      ?? seqStats.sequence?.classificationCounts
      ?? {};
    return {
      seqGaps: seqStats.seqGaps,
      gapFrames: seqStats.gapFrames,
      seqDuplicate: Number(classificationCounts.duplicate ?? 0) || 0,
      seqOutOfOrder: Number(classificationCounts['out-of-order'] ?? 0) || 0,
      seqForwardJump: Number(classificationCounts['forward-jump'] ?? 0) || 0,
      seqWrapAmbiguous: Number(classificationCounts['wrap-ambiguous'] ?? 0) || 0,
      seqAmbiguousEvents: Number(seqStats.ambiguousCount ?? 0) || 0,
      badMagic: parserDiff.badMagic,
      badLength: parserDiff.badLength,
      badHeaderCrc: parserDiff.badHeaderCrc,
      shortFrames: parserDiff.shortFrames,
      badFrames: parserDiff.badFrames,
      badMagicBytes: parserDiff.badMagicBytes,
      truncatedBytes,
      hostRingOverwritten: storeStats.overwrittenBytes,
      receivedBytes: capture.receivedBytes,
      expectedBytes: capture.expectedBytes,
      overflowBytes: storeStats.overflowBytes ?? 0,
    };
  }

  #recordTailParserBreak(capture) {
    if (capture === null || capture.store === null || typeof capture.store.addBreak !== 'function') return;
    // A capture boundary is not a stream boundary: flush the parser so a partial
    // trailing header or payload is counted as a short frame/resync and recorded
    // as a tail break instead of being silently left in the parser buffer.
    if (this.#parser.pendingBytes > 0) {
      const flushedEvents = this.#parser.flush();
      for (const event of flushedEvents) {
        if (event.type === 'sky1') this.#handleControlFrame(event);
        else if (event.type === 'skyl') this.#handleDataFrame(event);
      }
    }
    const current = snapshotParserCounters(this.#parserSnapshot());
    const loss = parserLossSince(capture.lastParserCounters, current);
    if (loss.reasons.length > 0) {
      const stats = capture.store.stats();
      capture.store.addBreak(stats.newestOffset, loss.reasons);
    } else if (this.#parser.pendingBytes > 0) {
      // Defensive fail-closed path if a parser tail could not be drained.
      const stats = capture.store.stats();
      capture.store.addBreak(stats.newestOffset, ['short-frame', 'resync']);
    }
    capture.lastParserCounters = current;
  }

  #finalizeCapture(capture, {
    status,
    expectedState,
    unknownReason = null,
    extraReasons = [],
    expectedBytes = undefined,
  } = {}) {
    this.#recordTailParserBreak(capture);
    const previousSeqStats = capture.seqTracker.stats();
    if (capture.mode === 'burst' && capture.readSeqStats !== undefined && capture.readSeqStats !== null) {
      // Burst collector used a dedicated seq tracker; keep its stats.
    } else {
      capture.readSeqStats = null;
    }
    const seqStats = capture.mode === 'burst' && capture.readSeqStats !== null ? capture.readSeqStats : previousSeqStats;
    capture.seqStats = seqStats;
    if (expectedBytes !== undefined) capture.expectedBytes = expectedBytes;
    const host = this.#captureHostCounters(capture);
    const phaseReasons = [];
    if (capture.config.width === LA_WIDTH_16 && typeof capture.store.breaks === 'function') {
      const rawBreaks = capture.store.breaks();
      const phaseEntries = describeBreakPhases(rawBreaks, { width: LA_WIDTH_16 });
      if (phaseEntries.some((entry) => entry.phaseUnknown === true) && !phaseReasons.includes(PHASE_UNKNOWN_REASON)) {
        phaseReasons.push(PHASE_UNKNOWN_REASON);
      }
    }
    const integrity = buildIntegrity({
      mode: capture.mode,
      status,
      host,
      config: capture.config,
      expectedState,
      expectedBytes: capture.expectedBytes,
      receivedBytes: capture.receivedBytes,
      extraReasons: [
        ...(unknownReason === null ? [] : [unknownReason]),
        ...extraReasons,
        ...phaseReasons,
      ],
    });
    capture.final = true;
    capture.finalizedAt = this.#now();
    capture.finalStatus = status;
    capture.integrity = integrity;
    capture.complete = integrity.ok === true;
    capture.captureState = unknownReason === null
      ? (capture.mode === 'burst' ? 'burst_done' : 'stream_stopped')
      : 'unknown';
    return integrity;
  }

  async startBurst({ config = undefined, client = null, authorize } = {}) {
    const problem = this.#requireWritableControl();
    if (problem !== null) return mapValidity(problem, { executed: false, outcome: 'not-executed' });
    const selected = this.#configFromParams(config, { required: true });
    if (selected.error !== undefined) {
      return mapValidity(selected.error, { executed: false, outcome: 'not-executed' });
    }
    return this.#withWriteLock(async () => {
      const priorCaptureState = this.#captureState;
      this.#captureState = 'configuring';
      const configured = await this.#sendConfigLocked(selected.config, client, authorize);
      if (configured.ok !== true) {
        this.#captureState = this.#dirty ? 'unknown' : priorCaptureState;
        return configured;
      }
      this.#captureState = 'burst_running';
      const started = await this.#command({
        opcode: SKY_OPCODES.LA_START_BURST, authorize,
        timeoutMs: this.#timeouts.startBurst,
        client,
      });
      if (started.kind !== 'response') {
        this.#captureState = this.#dirty ? 'unknown' : priorCaptureState;
        return mapValidity(started.error ?? logicError(LOGIC_ERROR_CODES.TIMEOUT, 'START_BURST failed'), {
          executed: true,
          outcome: started.outcome ?? 'unknown',
        });
      }
      if (started.status !== SKY_STATUS.OK) {
        const decoded = decodeStartResponseBody(SKY_OPCODES.LA_START_BURST, started.status, started.body);
        const error = firmwareStatusError(SKY_OPCODES.LA_START_BURST, started.status, {
          laStatus: decoded.laStatus ?? undefined,
        });
        if (started.status === SKY_STATUS.TIMEOUT) {
          this.#captureState = 'error';
          this.#dirty = false;
        } else {
          this.#captureState = priorCaptureState;
        }
        return mapValidity(error, { executed: true, outcome: 'failed' });
      }
      const decoded = decodeStartResponseBody(SKY_OPCODES.LA_START_BURST, started.status, started.body);
      if (decoded.laStatus === null) {
        this.#markUnknown('start-burst-missing-status');
        return mapValidity(logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'START_BURST success response is missing the 80-byte LaStatus', {
          reason: 'missing-la-status',
          bodyLength: started.body?.length ?? 0,
        }), { executed: true, outcome: 'unknown' });
      }
      const status = decoded.laStatus;
      this.#lastDeviceStatus = status;
      this.#generation += 1;
      const capture = {
        captureId: `logic-cap-${this.#sessionId}-${this.#generation}`,
        generation: this.#generation,
        sessionId: this.#sessionId,
        mode: 'burst',
        config: selected.config,
        status,
        finalStatus: null,
        captureState: 'readback',
        createdAt: this.#now(),
        finalizedAt: null,
        final: false,
        store: createBurstStore({ maxBytes: Math.max(1, Math.min(LOGIC_LIMITS.maxCaptureBytes, selected.config.bytes)) }),
        seqTracker: createSeqTracker(),
        readSeqStats: null,
        parserBaseline: this.#parserSnapshot(),
        lastParserCounters: this.#parserSnapshot(),
        receivedBytes: 0,
        expectedBytes: null,
        readTruncatedBytes: 0,
        complete: false,
        integrity: null,
        stopUnknown: false,
        unknownReason: null,
      };
      this.#capture = capture;
      this.#pendingStreamCapture = null;
      this.#burstCollector = null;
      this.#appendEvent('capture_started', {
        captureId: capture.captureId,
        generation: capture.generation,
        mode: 'burst',
        config: selected.config,
        status,
        sideEffects: selected.sideEffects,
      });
      // Reset sequence tracking at capture start; burst read uses its own tracker.
      const capturedBytes = status.bytes_captured;
      if (capturedBytes > 0) {
        // Ask for the full configured length: the firmware truncates to the
        // actually captured bytes as a success, which exposes truncation as
        // an explicit integrity fact instead of hiding a short capture.
        const readLen = selected.config.bytes;
        const readResult = await this.#performReadBurstLocked({
          capture,
          offset: 0,
          len: readLen,
          capturedBytes,
          state: status.state,
          timeoutMs: this.#timeouts.readBurst,
          client,
        });
        if (readResult.ok !== true) {
          // Keep a readable capture with complete:false and an explicit reason.
          capture.receivedBytes = readResult.receivedBytes ?? 0;
          capture.expectedBytes = readResult.expectedTotal ?? readLen;
          capture.readSeqStats = { seqGaps: 0, gapFrames: 0 };
          this.#finalizeCapture(capture, {
            status,
            expectedState: LA_STATE.BURST_DONE,
            unknownReason: this.#dirty ? 'capture-state-unknown' : null,
            extraReasons: [readResult.error?.details?.reason ?? 'read-burst-failed'].filter(Boolean),
          });
          const finalCaptureState = this.#dirty ? 'unknown' : (LA_STATE_NAMES[status.state] ?? 'burst_done');
          capture.captureState = finalCaptureState;
          this.#captureState = finalCaptureState;
          this.#revision += 1;
          const error = {
            ...readResult,
            executed: true,
            outcome: this.#dirty ? 'unknown' : 'failed',
            capture: this.#captureSummary(capture),
            sideEffects: selected.sideEffects,
          };
          return error;
        }
        capture.receivedBytes = readResult.receivedBytes;
        capture.expectedBytes = readResult.total;
        capture.readSeqStats = readResult.seqStats;
        if (readResult.bytes.length > 0) capture.store.append(readResult.bytes);
        const readBreaks = typeof readResult.store?.breaks === 'function' ? readResult.store.breaks() : [];
        for (const entry of readBreaks) {
          capture.store.addBreak(entry.offsetBytes, entry.reasons, entry);
        }
        if (readResult.truncated) capture.readTruncatedBytes += readResult.truncatedBytes;
      } else {
        capture.expectedBytes = 0;
        capture.readSeqStats = { seqGaps: 0, gapFrames: 0 };
        if (selected.config.bytes > 0) {
          capture.readTruncatedBytes += selected.config.bytes;
        }
      }
      const integrity = this.#finalizeCapture(capture, {
        status,
        expectedState: LA_STATE.BURST_DONE,
        extraReasons: [],
      });
      this.#captureState = 'burst_done';
      this.#dirty = false;
      this.#writeBlocked = false;
      this.#revision += 1;
      this.#appendEvent(capture.complete ? 'capture_complete' : 'capture_incomplete', {
        captureId: capture.captureId,
        generation: capture.generation,
        integrity,
        sideEffects: selected.sideEffects,
      });
      return logicOk({
        ...this.#captureSummary(capture, { sideEffects: selected.sideEffects }),
        revision: this.#revision,
        leaseId: this.#leaseId,
      });
    });
  }

  async startStream({ config = undefined, client = null, authorize } = {}) {
    const problem = this.#requireWritableControl();
    if (problem !== null) return mapValidity(problem, { executed: false, outcome: 'not-executed' });
    const selected = this.#configFromParams(config, { required: true });
    if (selected.error !== undefined) {
      return mapValidity(selected.error, { executed: false, outcome: 'not-executed' });
    }
    if (selected.config.clkSrc === 2) {
      return mapValidity(logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'START_STREAM does not support clkSrc=2 (SW toggle)', {
        reason: 'clk-src-unsupported-for-stream',
        clkSrc: 2,
      }), { executed: false, outcome: 'not-executed' });
    }
    return this.#withWriteLock(async () => {
      const priorCaptureState = this.#captureState;
      this.#captureState = 'configuring';
      const configured = await this.#sendConfigLocked(selected.config, client, authorize);
      if (configured.ok !== true) {
        this.#captureState = this.#dirty ? 'unknown' : priorCaptureState;
        return configured;
      }
      this.#generation += 1;
      const pending = {
        captureId: `logic-cap-${this.#sessionId}-${this.#generation}`,
        generation: this.#generation,
        sessionId: this.#sessionId,
        mode: 'stream',
        config: selected.config,
        status: null,
        finalStatus: null,
        captureState: 'streaming',
        createdAt: this.#now(),
        finalizedAt: null,
        final: false,
        store: createStreamRing({
          capacityBytes: this.#ringCapacityBytes,
          sampleBytes: selected.config.width === LA_WIDTH_16 ? 2 : 1,
        }),
        seqTracker: createSeqTracker(),
        readSeqStats: null,
        parserBaseline: this.#parserSnapshot(),
        lastParserCounters: this.#parserSnapshot(),
        receivedBytes: 0,
        expectedBytes: null,
        readTruncatedBytes: 0,
        complete: false,
        integrity: null,
        stopUnknown: false,
        unknownReason: null,
      };
      this.#pendingStreamCapture = pending;
      const started = await this.#command({
        opcode: SKY_OPCODES.LA_START_STREAM, authorize,
        timeoutMs: this.#timeouts.startBurst,
        client,
      });
      if (started.kind !== 'response') {
        if (this.#pendingStreamCapture === pending) this.#pendingStreamCapture = null;
        this.#captureState = this.#dirty ? 'unknown' : priorCaptureState;
        return mapValidity(started.error ?? logicError(LOGIC_ERROR_CODES.TIMEOUT, 'START_STREAM failed'), {
          executed: true,
          outcome: started.outcome ?? 'unknown',
        });
      }
      if (started.status !== SKY_STATUS.OK) {
        if (this.#pendingStreamCapture === pending) this.#pendingStreamCapture = null;
        if (started.status === SKY_STATUS.TIMEOUT) {
          this.#captureState = 'error';
          this.#dirty = false;
        } else {
          this.#captureState = priorCaptureState;
        }
        const decoded = decodeStartResponseBody(SKY_OPCODES.LA_START_STREAM, started.status, started.body);
        return mapValidity(firmwareStatusError(SKY_OPCODES.LA_START_STREAM, started.status, {
          laStatus: decoded.laStatus ?? undefined,
        }), { executed: true, outcome: 'failed' });
      }
      const decoded = decodeStartResponseBody(SKY_OPCODES.LA_START_STREAM, started.status, started.body);
      if (decoded.laStatus === null) {
        if (this.#pendingStreamCapture === pending) this.#pendingStreamCapture = null;
        this.#markUnknown('start-stream-missing-status');
        return mapValidity(logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'START_STREAM success response is missing the 80-byte LaStatus', {
          reason: 'missing-la-status',
          bodyLength: started.body?.length ?? 0,
        }), { executed: true, outcome: 'unknown' });
      }
      pending.status = decoded.laStatus;
      this.#lastDeviceStatus = decoded.laStatus;
      this.#pendingStreamCapture = null;
      this.#capture = pending;
      this.#captureState = 'streaming';
      this.#dirty = false;
      this.#writeBlocked = false;
      this.#revision += 1;
      // Provisional (in-progress) integrity snapshot; final verdict comes after STOP.
      const host = this.#captureHostCounters(pending);
      const provisional = buildIntegrity({
        mode: 'stream',
        status: decoded.laStatus,
        host,
        config: pending.config,
        expectedState: LA_STATE.STREAMING,
        extraReasons: ['capture-in-progress'],
      });
      pending.integrity = provisional;
      pending.complete = false;
      this.#appendEvent('capture_started', {
        captureId: pending.captureId,
        generation: pending.generation,
        mode: 'stream',
        config: selected.config,
        status: decoded.laStatus,
        sideEffects: selected.sideEffects,
      });
      return logicOk({
        ...this.#captureSummary(pending, { sideEffects: selected.sideEffects }),
        complete: false,
        final: false,
        revision: this.#revision,
        leaseId: this.#leaseId,
      });
    });
  }

  async stop({ client = null } = {}) {
    if (this.#closed || this.#closing || this.#linkState === 'closed') {
      return mapValidity(logicError(LOGIC_ERROR_CODES.NOT_OPEN, 'logic session is closed', { reason: 'closed' }), {
        executed: false,
        outcome: 'not-executed',
      });
    }
    if (this.#linkState !== 'open') {
      return mapValidity(logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'logic transport is disconnected; STOP cannot be delivered', {
        reason: 'disconnected',
        captureState: this.#captureState,
      }), { executed: false, outcome: 'unknown' });
    }
    const stopTimeoutMs = Math.max(1, this.#timeouts.stop);
    const stopDeadlineAt = Date.now() + stopTimeoutMs;
    const stopTask = this.#withWriteLock(async () => {
      // A queued STOP can outlive its caller and acquire the lock in a new stream.
      if (Date.now() >= stopDeadlineAt) return { kind: 'timeout', expiredBeforeSend: true };
      const tail = this.#capture;
      if (tail?.mode === 'stream' && !tail.final && this.#parser.pendingBytes > 0) {
        // A read can finish one frame and start another. Only flush a stalled
        // fragment that could otherwise swallow the STOP response.
        const received = tail.receivedBytes;
        const stalled = () => this.#parser.pendingBytes > 0 && tail.receivedBytes === received;
        const graceMs = Math.min(LOGIC_LIMITS.readPollMs, Math.floor((stopDeadlineAt - Date.now()) / 4));
        await this.#waitForStreamTail(tail, stalled, Date.now() + graceMs);
        if (Date.now() >= stopDeadlineAt) return { kind: 'timeout', expiredBeforeSend: true };
        if (this.#isCurrentCapture(tail) && stalled()) this.#recordTailParserBreak(tail);
      }
      const remainingMs = stopDeadlineAt - Date.now();
      if (remainingMs <= 0) return { kind: 'timeout', expiredBeforeSend: true };
      return this.#sendLocked({
        opcode: SKY_OPCODES.LA_STOP,
        timeoutMs: remainingMs,
      });
    });
    // The outer deadline covers both lock queueing and the write/response
    // round-trip; a queued STOP that misses the deadline must never send.
    const raced = await raceWithTimeout(stopTask, stopTimeoutMs);
    const result = raced.timedOut
      ? { kind: 'timeout' }
      : raced.error !== undefined
        ? {
          kind: 'write-error',
          error: logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'STOP failed while waiting for the write lock', {
            reason: 'stop-error',
            detail: raced.error instanceof Error ? raced.error.message : String(raced.error),
          }),
        }
        : (raced.value ?? { kind: 'timeout' });
    {
      if (result.kind !== 'response') {
        if (result.kind === 'timeout') {
          this.#markUnknown('stop-timeout');
          const active = this.#capture !== null && this.#capture.final !== true ? this.#capture : null;
          if (active !== null) {
            this.#finalizeCapture(active, {
              status: active.finalStatus ?? active.status,
              expectedState: active.mode === 'stream' ? LA_STATE.STREAM_STOPPED : LA_STATE.BURST_DONE,
              unknownReason: 'stop-timeout',
            });
            active.captureState = 'unknown';
          }
          this.#captureState = 'unknown';
          this.#dirty = true;
          this.#writeBlocked = true;
          this.#appendEvent('stop_timeout', { captureState: 'unknown', dirty: true });
          return mapValidity(logicError(LOGIC_ERROR_CODES.TIMEOUT, `STOP response timed out after ${this.#timeouts.stop}ms; capture state is unknown`, {
            reason: 'stop-timeout',
            captureState: 'unknown',
            dirty: true,
            captureId: active?.captureId ?? null,
          }), { executed: true, outcome: 'unknown' });
        }
        const failure = this.#responseStatus(result, SKY_OPCODES.LA_STOP, { timeoutMs: this.#timeouts.stop, client });
        return mapValidity(failure.error ?? logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'STOP failed'), {
          executed: failure.executed ?? true,
          outcome: failure.outcome ?? 'unknown',
        });
      }
      if (result.status !== SKY_STATUS.OK) {
        this.#markUnknown('stop-rejected');
        return mapValidity(firmwareStatusError(SKY_OPCODES.LA_STOP, result.status, { reason: 'stop-rejected' }), {
          executed: true,
          outcome: 'failed',
        });
      }
      const decoded = decodeStartResponseBody(SKY_OPCODES.LA_STOP, result.status, result.body);
      if (decoded.laStatus === null) {
        this.#markUnknown('stop-missing-status');
        return mapValidity(logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'STOP success response is missing the 80-byte LaStatus', {
          reason: 'missing-la-status',
          bodyLength: result.body?.length ?? 0,
        }), { executed: true, outcome: 'unknown' });
      }
      const status = decoded.laStatus;
      this.#lastDeviceStatus = status;
      const active = this.#capture !== null && this.#capture.final !== true ? this.#capture : null;
      let integrity = null;
      if (active !== null) {
        const expectedState = active.mode === 'stream' ? LA_STATE.STREAM_STOPPED : LA_STATE.BURST_DONE;
        const expectedBytes = active.mode === 'stream'
          ? (status.stream_bytes_sent > 0 ? status.stream_bytes_sent : null)
          : (status.bytes_captured > 0 ? status.bytes_captured : active.expectedBytes);
        const needsData = () => this.#parser.pendingBytes > 0
          || (expectedBytes !== null && active.receivedBytes < expectedBytes);
        if (active.mode === 'stream' && needsData()) {
          const deadline = Math.min(stopDeadlineAt, Date.now() + 2 * LOGIC_LIMITS.readPollMs);
          await this.#waitForStreamTail(active, needsData, deadline);
          const problem = this.#requireOpen();
          if (problem !== null) return mapValidity(problem, { executed: true, outcome: 'unknown' });
          // Another STOP or STATUS reconciliation can finalize while unlocked.
          // Never flush the shared parser or publish state for a stale capture.
          if (!this.#isCurrentCapture(active)) {
            return mapValidity(logicError(LOGIC_ERROR_CODES.COMMAND_FAILED, 'STOP superseded during stream drain', {
              reason: 'stop-superseded', captureId: active.captureId, generation: active.generation,
            }), { executed: true, outcome: 'failed' });
          }
        }
        integrity = this.#finalizeCapture(active, {
          status,
          expectedState,
          expectedBytes,
        });
        active.captureState = status.state === LA_STATE.STREAM_STOPPED
          ? 'stream_stopped'
          : status.state === LA_STATE.BURST_DONE
            ? 'burst_done'
            : status.state === LA_STATE.ERROR
              ? 'error'
              : (active.mode === 'stream' ? 'stream_stopped' : 'burst_done');
      }
      if (status.state === LA_STATE.STREAM_STOPPED) this.#captureState = 'stream_stopped';
      else if (status.state === LA_STATE.BURST_DONE) this.#captureState = 'burst_done';
      else if (status.state === LA_STATE.IDLE) this.#captureState = active !== null ? this.#captureState : 'idle';
      else this.#captureState = active !== null ? this.#capture?.captureState ?? 'stream_stopped' : 'idle';
      this.#dirty = false;
      this.#writeBlocked = false;
      this.#revision += 1;
      this.#appendEvent('capture_stopped', {
        captureId: active?.captureId ?? this.#capture?.captureId ?? null,
        generation: active?.generation ?? this.#generation,
        status,
        integrity,
        sideEffects: active !== null ? sideEffectsForWidth(active.config.width) : null,
      });
      const value = {
        ...this.#snapshotValue({ client }),
        stopped: true,
        status,
        captureId: active?.captureId ?? this.#capture?.captureId ?? null,
        generation: active?.generation ?? this.#generation,
        captureState: this.#captureState,
        complete: active?.complete ?? null,
        integrity: integrity ?? active?.integrity ?? this.#capture?.integrity ?? null,
        capture: this.#capture === null ? null : this.#captureSummary(this.#capture),
        sideEffects: active !== null ? sideEffectsForWidth(active.config.width) : (this.#lastConfig !== null ? sideEffectsForWidth(this.#lastConfig.width) : null),
        revision: this.#revision,
        leaseId: this.#leaseId,
      };
      return logicOk(value);
    }
  }

  /** Read-only LA_STATUS query used for post-timeout/disconnect reconciliation. */
  async queryStatus({ refresh = true, client = null } = {}) {
    const problem = this.#requireOpen();
    if (problem !== null) return mapValidity(problem, { executed: false, outcome: 'not-executed' });
    if (refresh !== true) {
      return logicOk({
        ...this.#snapshotValue({ client }),
        refreshed: false,
        captureState: this.#captureState,
        dirty: this.#dirty,
        captureId: this.#capture?.captureId ?? null,
        complete: this.#capture?.complete ?? null,
        integrity: this.#capture?.integrity ?? null,
        capture: this.#capture === null ? null : this.#captureSummary(this.#capture),
      });
    }
    return this.#withWriteLock(async () => {
      const result = await this.#command({
        opcode: SKY_OPCODES.LA_STATUS,
        timeoutMs: this.#timeouts.command,
        client,
      });
      if (result.kind !== 'response') {
        return mapValidity(result.error ?? logicError(LOGIC_ERROR_CODES.TIMEOUT, 'LA_STATUS failed'), {
          executed: false,
          outcome: 'unknown',
        });
      }
      if (result.status !== SKY_STATUS.OK) {
        return mapValidity(firmwareStatusError(SKY_OPCODES.LA_STATUS, result.status), {
          executed: true,
          outcome: 'failed',
        });
      }
      const status = decodeLaStatus(result.body);
      if (status === null) {
        return mapValidity(logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'LA_STATUS response body is not 80 bytes', {
          reason: 'short-la-status',
          bodyLength: result.body?.length ?? 0,
        }), { executed: true, outcome: 'failed' });
      }
      this.#lastDeviceStatus = status;
      let reconciled = false;
      if (this.#dirty) {
        const running = status.state === LA_STATE.STREAMING || status.state === LA_STATE.BURST_RUNNING;
        if (!running) {
          this.#dirty = false;
          this.#writeBlocked = false;
          reconciled = true;
          const active = this.#capture !== null && (this.#capture.final !== true || this.#capture.stopUnknown) ? this.#capture : null;
          if (active !== null) {
            const expectedState = active.mode === 'stream' ? LA_STATE.STREAM_STOPPED : LA_STATE.BURST_DONE;
            const expectedBytes = active.mode === 'stream'
              ? (status.stream_bytes_sent > 0 ? status.stream_bytes_sent : active.expectedBytes)
              : (status.bytes_captured > 0 ? status.bytes_captured : active.expectedBytes);
            this.#finalizeCapture(active, {
              status,
              expectedState,
              expectedBytes,
              unknownReason: null,
            });
            active.stopUnknown = false;
            active.unknownReason = null;
          }
          if (status.state === LA_STATE.STREAM_STOPPED) this.#captureState = 'stream_stopped';
          else if (status.state === LA_STATE.BURST_DONE) this.#captureState = 'burst_done';
          else if (status.state === LA_STATE.ERROR) this.#captureState = 'error';
          else this.#captureState = 'idle';
          this.#appendEvent('status_reconciled', {
            state: status.state,
            stateName: LA_STATE_NAMES[status.state] ?? 'unknown',
            captureState: this.#captureState,
          });
        } else {
          this.#captureState = status.state === LA_STATE.STREAMING ? 'streaming' : 'burst_running';
        }
      } else if (status.state === LA_STATE.IDLE && this.#captureState !== 'streaming') {
        this.#captureState = 'idle';
      }
      return logicOk({
        ...this.#snapshotValue({ client }),
        status,
        refreshed: true,
        reconciled,
        captureState: this.#captureState,
        dirty: this.#dirty,
        captureId: this.#capture?.captureId ?? null,
        complete: this.#capture?.complete ?? null,
        integrity: this.#capture?.integrity ?? null,
        capture: this.#capture === null ? null : this.#captureSummary(this.#capture),
        revision: this.#revision,
        leaseId: this.#leaseId,
      });
    });
  }

  close() {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closing = true;
    this.#closePromise = this.#performClose();
    return this.#closePromise;
  }

  async #performClose() {
    const closeDeadlineAt = Date.now() + Math.max(1, this.#timeouts.close);
    const remainingCloseMs = () => Math.max(1, closeDeadlineAt - Date.now());
    let stopAttempted = false;
    let stopSucceeded = null;
    const active = (this.#capture !== null && this.#capture.final !== true)
      || this.#pendingStreamCapture !== null || this.#captureState === 'burst_running';
    if (this.#linkState === 'open' && (active || this.#captureState === 'streaming' || this.#dirty)) {
      stopAttempted = true;
      const stopBudgetMs = Math.max(1, Math.min(this.#timeouts.close, remainingCloseMs()));
      const stopDeadlineAt = Date.now() + stopBudgetMs;
      const stopTask = this.#withWriteLock(async () => {
        const remainingMs = stopDeadlineAt - Date.now();
        if (remainingMs <= 0 || this.#linkState !== 'open') return { kind: 'timeout', expiredBeforeSend: true };
        return this.#sendLocked({
          opcode: SKY_OPCODES.LA_STOP,
          timeoutMs: remainingMs,
          allowClosing: true,
        });
      }).then((stopped) => stopped.kind === 'response' && stopped.status === SKY_STATUS.OK, () => false);
      const raced = await raceWithTimeout(stopTask, stopBudgetMs);
      stopSucceeded = raced.timedOut ? false : raced.value === true;
      if (stopSucceeded !== true) this.#markUnknown('close-stop-failed');
    }
    this.#linkState = 'closing';
    this.#closed = true;
    this.#closing = false;
    this.#unsubscribeAll();
    this.#failAllWaiters({ kind: 'disconnected', error: logicError(LOGIC_ERROR_CODES.DISCONNECTED, 'logic session closed') });
    this.#failBurstCollector({ kind: 'disconnected' });
    const closeBudgetMs = remainingCloseMs();
    const transportClose = Promise.resolve().then(() => this.#transport.close({ timeoutMs: closeBudgetMs }));
    const closed = await raceWithTimeout(transportClose, closeBudgetMs);
    let transportUnconfirmed = this.#openReleaseUnconfirmed || closed.timedOut || Object.hasOwn(closed, 'error') || closed.value === false;
    try {
      for (const state of [closed.value, closed.value?.value, this.#transport.resourceStatus?.()]) {
        if (state?.ok === false || state?.closed === false || releaseUnconfirmed(state)) transportUnconfirmed = true;
      }
      if (releaseUnconfirmed(this.#transport)) transportUnconfirmed = true;
    } catch { transportUnconfirmed = true; }
    const stopped = stopSucceeded !== false && !this.#dirty && this.#captureState !== 'unknown'
      && (!active || stopSucceeded === true);
    this.#linkState = 'closed';
    if (this.#captureState !== 'unknown') this.#captureState = 'closed';
    this.#appendEvent('session.closed', {
      sessionId: this.#sessionId,
      stopAttempted,
      stopSucceeded,
      captureState: this.#captureState,
    });
    const value = {
      sessionId: this.#sessionId, closed: stopped && !transportUnconfirmed,
      captureState: this.#captureState, stopAttempted, stopSucceeded, stopped,
      transportUnconfirmed, dirty: this.#dirty, revision: this.#revision, leaseId: this.#leaseId,
      capture: this.#capture === null ? null : this.#captureSummary(this.#capture),
    };
    if (!value.closed) return logicError(LOGIC_ERROR_CODES.STATE_UNKNOWN, 'Logic shutdown unconfirmed',
      { reason: transportUnconfirmed ? 'transport-unconfirmed' : 'stop-unconfirmed',
        transportUnconfirmed, stopped, leaseReleased: false },
      { executed: true, outcome: 'unknown', value });
    return logicOk(value);
  }

  async dispose() {
    return this.close();
  }

  /* ───────────────────────── read / edges / measure ───────────────────────── */

  #captureProblem(captureId, generation) {
    if (this.#capture === null) {
      return logicError(LOGIC_ERROR_CODES.NOT_FOUND, 'no logic capture is available in this session', { reason: 'no-capture' });
    }
    if (captureId !== undefined && captureId !== null) {
      if (typeof captureId !== 'string' || captureId !== this.#capture.captureId) {
        return logicError(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'captureId refers to an older or unknown capture', {
          reason: 'capture-changed',
          captureId: String(captureId),
          currentCaptureId: this.#capture.captureId,
          currentGeneration: this.#generation,
        });
      }
    }
    if (generation !== undefined && generation !== null && generation !== this.#capture.generation) {
      return logicError(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'generation has changed since the cursor was issued', {
        reason: 'generation-changed',
        generation,
        currentGeneration: this.#generation,
      });
    }
    return null;
  }

  #readSamplesSync(params = {}) {
    const limitDefault = LOGIC_LIMITS.defaultPageBytes;
    const limitMax = LOGIC_LIMITS.maxPageBytes;
    let offsetBytes = params.offsetBytes;
    let cursorData = null;
    let fromCursor = false;
    if (params.cursor !== undefined && params.cursor !== null) {
      cursorData = decodeCursor(params.cursor);
      if (cursorData === null) {
        return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'cursor is not a valid logic sample cursor', {
          reason: 'invalid-cursor',
        });
      }
      if (offsetBytes !== undefined && offsetBytes !== cursorData.offsetBytes) {
        return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'cursor and offsetBytes disagree', {
          reason: 'cursor-offset-conflict',
        });
      }
      const cursorProblem = this.#captureProblem(cursorData.captureId, cursorData.generation);
      if (cursorProblem !== null) return cursorProblem;
      offsetBytes = cursorData.offsetBytes;
      fromCursor = true;
    } else {
      const captureProblem = this.#captureProblem(params.captureId, params.generation);
      if (captureProblem !== null) return captureProblem;
    }
    const capture = this.#capture;
    if (capture === null) {
      return logicError(LOGIC_ERROR_CODES.NOT_FOUND, 'no logic capture is available in this session', { reason: 'no-capture' });
    }
    const limit = params.limit === undefined || params.limit === null ? limitDefault : params.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > limitMax) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `limit must be an integer 1..${limitMax}`, {
        reason: 'invalid-limit',
      });
    }
    const stats = capture.store.stats();
    const implicitOffset = offsetBytes === undefined || offsetBytes === null;
    if (implicitOffset) {
      offsetBytes = stats.oldestOffset;
    }
    if (!Number.isInteger(offsetBytes) || offsetBytes < 0) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'offsetBytes must be a non-negative integer', {
        reason: 'invalid-offset',
      });
    }
    const width = capture.config.width;
    // Bare caller offsets must stay even for 16-bit reads, but a cursor issued
    // by this reader can legitimately point at an odd low-byte boundary after
    // an odd byte loss / odd anchor reanchored the rebuilt sample stream.
    if (width === LA_WIDTH_16 && !implicitOffset && !fromCursor && offsetBytes % 2 !== 0) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, '16-bit sample offset must be even', {
        reason: 'unaligned-16bit',
      });
    }
    // A 16-bit page may read one byte beyond `limit` only to finish the sample
    // pair whose low byte starts inside the limit; the reported page bytes and
    // cursor consume that partner together.
    const readWindowBytes = width === LA_WIDTH_16 ? limit + 1 : limit;
    const read = capture.store.read(offsetBytes, readWindowBytes);
    if (read.ok !== true) {
      return logicError(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'requested samples were overwritten in the host ring', {
        reason: read.reason ?? 'overwritten',
        oldestOffset: read.oldestOffset ?? stats.oldestOffset,
        newestOffset: read.newestOffset ?? stats.newestOffset,
        capacityBytes: stats.capacityBytes,
        overwrittenBytes: read.overwrittenBytes ?? stats.overwrittenBytes,
        captureId: capture.captureId,
        generation: capture.generation,
      });
    }
    const status = capture.finalStatus ?? capture.status;
    const rate = getRateInfo(status ?? capture.config, { calibratedExternalHz: this.#calibratedExternalHz });
    let bytes = read.bytes;
    let consumedBytes = 0;
    let unpacked = null;
    let phaseUnknown = false;
    let samplesSuppressed = false;
    let incompleteReasons = null;
    let eof = read.eof === true;
    let sampleStart = offsetBytes;
    if (width === LA_WIDTH_16) {
      const breaks = typeof capture.store.breaks === 'function' ? capture.store.breaks() : [];
      const byteBase = stats.oldestOffset;
      const byteLength = stats.bufferedBytes;
      const phaseRuns = build16BitPhaseRuns({ byteLength, byteBase, breaks });
      const pageStartRel = offsetBytes - byteBase;
      const available = read.bytes.length;
      const budget = Math.min(limit, available);
      const budgetEndRel = pageStartRel + budget;
      const overlappingRuns = phaseRuns.runs.filter((run) => (
        run.startByte < budgetEndRel && run.endByte > pageStartRel
      ));
      phaseUnknown = overlappingRuns.some((run) => !run.phaseKnown);
      // Buffer-relative byte index of the first sample pair actually decoded
      // in this page, or null when the page yields no sample.
      let firstPairIndex = null;
      if (phaseUnknown) {
        // Suppress the whole page, but never swallow buffered bytes of a later
        // known run (e.g. an anchored suffix after the tainted range): stop the
        // page at the first tainted run's end so the cursor lands exactly on
        // the reopened known boundary instead of skipping its first samples.
        consumedBytes = budget;
        const firstUnknown = overlappingRuns
          .filter((run) => !run.phaseKnown)
          .sort((a, b) => a.startByte - b.startByte)[0];
        if (firstUnknown !== undefined && firstUnknown.endByte > pageStartRel && firstUnknown.endByte < budgetEndRel) {
          consumedBytes = firstUnknown.endByte - pageStartRel;
        }
        bytes = read.bytes.subarray(0, consumedBytes);
        unpacked = { samples: [], sampleCount: 0, truncatedBytes: consumedBytes % 2 };
        samplesSuppressed = true;
      } else {
        const sampleValues = [];
        const runs = phaseRuns.runs;
        let runCursor = 0;
        let skipped = 0;
        const locateRun = (position) => {
          while (runCursor < runs.length && runs[runCursor].endByte <= position) runCursor += 1;
          const run = runs[runCursor];
          return run !== undefined && run.startByte <= position ? run : null;
        };
        let index = pageStartRel;
        while (index < budgetEndRel) {
          const run = locateRun(index);
          if (run === null || !run.phaseKnown) {
            skipped += 1;
            index += 1;
            continue;
          }
          const phaseAtByte = mod2((run.phaseAtStart ?? 0) + (index - run.startByte));
          if (phaseAtByte === 0) {
            const partner = index + 1;
            const partnerAvailable = partner - pageStartRel < available;
            // Pairs never cross a break boundary; a low byte at the end of the
            // byte budget may consume its partner byte just past the budget.
            if (partner < run.endByte && partnerAvailable) {
              if (firstPairIndex === null) firstPairIndex = index;
              const lo = index - pageStartRel;
              sampleValues.push(read.bytes[lo] | (read.bytes[lo + 1] << 8));
              index = partner + 1;
              continue;
            }
          }
          skipped += 1;
          index += 1;
        }
        consumedBytes = index - pageStartRel;
        bytes = read.bytes.subarray(0, consumedBytes);
        unpacked = { samples: sampleValues, sampleCount: sampleValues.length, truncatedBytes: skipped };
      }
      // sampleStart is the logical sample index of samples[0]: the absolute
      // byte position of the first decoded pair, which can sit one byte past
      // an odd page head (an orphan high byte) after a reanchor. When the page
      // decodes no pair, sampleStart stays the page's nominal sample
      // coordinate floor(offsetBytes / 2).
      sampleStart = firstPairIndex === null
        ? Math.floor(offsetBytes / 2)
        : Math.floor((byteBase + firstPairIndex) / 2);
      eof = offsetBytes + consumedBytes >= stats.newestOffset;
      const reasonList = [];
      for (const reason of Array.isArray(capture.integrity?.reasons) ? capture.integrity.reasons : []) {
        if (typeof reason === 'string' && reason !== '' && !reasonList.includes(reason)) reasonList.push(reason);
      }
      if (phaseUnknown && !reasonList.includes(PHASE_UNKNOWN_REASON)) reasonList.push(PHASE_UNKNOWN_REASON);
      incompleteReasons = reasonList;
    } else {
      consumedBytes = bytes.length;
      unpacked = unpackSamples(bytes, width);
    }
    const nextOffset = offsetBytes + consumedBytes;
    const nextCursor = eof ? null : encodeCursor(capture.captureId, capture.generation, nextOffset);
    return logicOk({
      sessionId: this.#sessionId,
      captureId: capture.captureId,
      generation: capture.generation,
      mode: capture.mode,
      captureState: capture.captureState,
      width,
      offsetBytes,
      byteLength: bytes.length,
      totalBytes: stats.totalBytes,
      bufferedBytes: stats.bufferedBytes,
      oldestOffset: stats.oldestOffset,
      newestOffset: stats.newestOffset,
      hostRingOverwritten: stats.overwrittenBytes,
      dataBase64: Buffer.from(bytes).toString('base64'),
      encoding: 'base64',
      samples: unpacked.samples,
      sampleStart,
      sampleCount: unpacked.sampleCount,
      leftoverBytes: unpacked.truncatedBytes,
      eof,
      nextOffset: eof ? null : nextOffset,
      nextCursor,
      ...(width === LA_WIDTH_16 ? {
        phase: phaseUnknown ? 'unknown' : 'known',
        phaseUnknown,
        ...(samplesSuppressed ? { samplesSuppressed: true } : {}),
        incompleteReasons,
        completenessReasons: incompleteReasons,
        reasons: incompleteReasons,
      } : {}),
      complete: capture.complete === true && !phaseUnknown,
      final: capture.final === true,
      integrity: capture.integrity,
      rate,
      timeAxis: buildTimeAxis(status ?? {}, {
        calibratedExternalHz: this.#calibratedExternalHz,
        hostDurationMs: capture.finalizedAt !== null ? Math.max(0, capture.finalizedAt - capture.createdAt) : null,
      }),
      capture: this.#captureSummary(capture),
      revision: this.#revision,
      leaseId: this.#leaseId,
    });
  }

  readSamples(params = {}) {
    return withReadEnvelope(this.#readSamplesSync(params));
  }

  readEvents(params = {}) {
    const currentCapture = this.#capture;
    if (params.captureId !== undefined && params.captureId !== null) {
      if (currentCapture === null || params.captureId !== currentCapture.captureId) {
        return withReadEnvelope(logicError(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'captureId refers to an older or unknown capture', {
          reason: 'capture-changed',
          captureId: String(params.captureId),
          currentCaptureId: currentCapture?.captureId ?? null,
          currentGeneration: this.#generation,
        }));
      }
    }
    if (params.generation !== undefined && params.generation !== null && params.generation !== this.#generation) {
      return withReadEnvelope(logicError(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'generation has changed since the event cursor was issued', {
        reason: 'generation-changed',
        generation: params.generation,
        currentGeneration: this.#generation,
      }));
    }
    const afterCursor = params.afterCursor !== undefined ? params.afterCursor : params.cursor;
    const result = this.#events.read({
      afterCursor,
      limit: params.limit,
      captureId: currentCapture?.captureId,
      generation: this.#generation,
      fromMs: params.fromMs,
      toMs: params.toMs,
    });
    if (result.ok !== true) {
      const code = result.code ?? LOGIC_ERROR_CODES.INVALID_ARGUMENT;
      return withReadEnvelope(logicError(code, code === LOGIC_ERROR_CODES.CURSOR_EXPIRED
        ? 'event cursor has expired or belongs to an older capture generation'
        : `invalid event read: ${result.reason}`, {
        reason: result.reason,
        oldestSeq: result.oldestSeq,
        newestSeq: result.newestSeq,
        capacity: result.capacity,
        dropped: result.dropped,
        captureId: currentCapture?.captureId ?? null,
        generation: this.#generation,
      }));
    }
    return logicOk({
      ...result,
      sessionId: this.#sessionId,
      captureId: currentCapture?.captureId ?? null,
      generation: this.#generation,
    });
  }

  #captureBytesForAnalysis(captureId, generation) {
    const problem = this.#captureProblem(captureId, generation);
    if (problem !== null) return { error: withReadEnvelope(problem) };
    const capture = this.#capture;
    if (capture === null) {
      return { error: withReadEnvelope(logicError(LOGIC_ERROR_CODES.NOT_FOUND, 'no logic capture is available in this session', { reason: 'no-capture' })) };
    }
    const stats = capture.store.stats();
    const bytes = capture.store.allBytes();
    const status = capture.finalStatus ?? capture.status;
    const rate = getRateInfo(status ?? capture.config, { calibratedExternalHz: this.#calibratedExternalHz });
    const sampleBytes = capture.config.width === LA_WIDTH_16 ? 2 : 1;
    const sampleBaseOffset = Math.floor(stats.oldestOffset / sampleBytes);
    const breaks = typeof capture.store.breaks === 'function' ? capture.store.breaks() : [];
    return { capture, bytes, stats, rate, status, sampleBytes, sampleBaseOffset, breaks };
  }

  readEdges(params = {}) {
    const selected = this.#captureBytesForAnalysis(params.captureId, params.generation);
    if (selected.error !== undefined) return selected.error;
    const { capture, bytes, rate, status, stats, sampleBaseOffset, breaks } = selected;
    const cursor = params.cursor;
    const result = extractEdges({
      bytes,
      width: capture.config.width,
      channels: params.channels,
      channelMask: params.channelMask,
      edge: params.edge ?? 'both',
      ...(params.offsetSamples === undefined ? {} : { offsetSamples: params.offsetSamples }),
      ...(cursor === undefined || cursor === null ? {} : { cursor }),
      ...(params.sampleCount === undefined ? {} : { sampleCount: params.sampleCount }),
      limit: params.limit === undefined ? LOGIC_LIMITS.maxEdgesPage : params.limit,
      rate,
      captureId: capture.captureId,
      generation: capture.generation,
      complete: capture.complete === true,
      integrity: capture.integrity,
      sampleBaseOffset,
      byteBase: stats.oldestOffset,
      breaks,
    });
    if (result.ok !== true) {
      if (result.error?.code === LOGIC_ERROR_CODES.CURSOR_EXPIRED) {
        return withReadEnvelope({
          ...result,
          error: {
            ...result.error,
            details: {
              ...result.error.details,
              oldestOffset: stats.oldestOffset,
              newestOffset: stats.newestOffset,
              capacityBytes: stats.capacityBytes,
              overwrittenBytes: stats.overwrittenBytes,
              captureId: capture.captureId,
              generation: capture.generation,
            },
          },
        });
      }
      return withReadEnvelope(result);
    }
    return logicOk({
      ...result.value,
      sessionId: this.#sessionId,
      oldestOffset: stats.oldestOffset,
      newestOffset: stats.newestOffset,
      hostRingOverwritten: stats.overwrittenBytes,
      captureState: capture.captureState,
      final: capture.final === true,
      timeAxis: buildTimeAxis(status ?? {}, {
        calibratedExternalHz: this.#calibratedExternalHz,
        hostDurationMs: capture.finalizedAt !== null ? Math.max(0, capture.finalizedAt - capture.createdAt) : null,
      }),
      capture: this.#captureSummary(capture),
      revision: this.#revision,
      leaseId: this.#leaseId,
    });
  }

  measure(params = {}) {
    const selected = this.#captureBytesForAnalysis(params.captureId, params.generation);
    if (selected.error !== undefined) return selected.error;
    const { capture, bytes, rate, status, stats, sampleBaseOffset, breaks } = selected;
    const result = measureChannels({
      bytes,
      width: capture.config.width,
      channels: params.channels,
      channelMask: params.channelMask,
      ...(params.offsetSamples === undefined ? {} : { offsetSamples: params.offsetSamples }),
      ...(params.sampleCount === undefined ? {} : { sampleCount: params.sampleCount }),
      rate,
      captureId: capture.captureId,
      generation: capture.generation,
      complete: capture.complete === true,
      integrity: capture.integrity,
      sampleBaseOffset,
      byteBase: stats.oldestOffset,
      breaks,
    });
    if (result.ok !== true) {
      if (result.error?.code === LOGIC_ERROR_CODES.CURSOR_EXPIRED) {
        return withReadEnvelope({
          ...result,
          error: {
            ...result.error,
            details: {
              ...result.error.details,
              oldestOffset: stats.oldestOffset,
              newestOffset: stats.newestOffset,
              capacityBytes: stats.capacityBytes,
              overwrittenBytes: stats.overwrittenBytes,
              captureId: capture.captureId,
              generation: capture.generation,
            },
          },
        });
      }
      return withReadEnvelope(result);
    }
    return logicOk({
      ...result.value,
      sessionId: this.#sessionId,
      oldestOffset: stats.oldestOffset,
      newestOffset: stats.newestOffset,
      hostRingOverwritten: stats.overwrittenBytes,
      captureState: capture.captureState,
      final: capture.final === true,
      timeAxis: buildTimeAxis(status ?? {}, {
        calibratedExternalHz: this.#calibratedExternalHz,
        hostDurationMs: capture.finalizedAt !== null ? Math.max(0, capture.finalizedAt - capture.createdAt) : null,
      }),
      capture: this.#captureSummary(capture),
      revision: this.#revision,
      leaseId: this.#leaseId,
    });
  }

}

export function createLogicSession(options) {
  return new LogicSession(options);
}

// Re-export helpers useful to service/tests without duplicating codec knowledge.
export { encodeCursor, decodeCursor, decodeSkylFrame, readU16 };
