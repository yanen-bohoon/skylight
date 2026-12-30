import { SerialPort as NativeSerialPort } from 'serialport';
import {
  DEFAULT_BAUD_RATE,
  DEFAULT_DATA_BITS,
  DEFAULT_FLOW,
  DEFAULT_PARITY,
  DEFAULT_STOP_BITS,
  createSerialOpenOptions,
} from './serial-open-options.js';
import { purgeNativeSerialInput } from './serial-native-close.js';

// Caps the pre-close receive purge: a wedged driver must not turn the purge
// itself into the thing that delays the disconnect.
const PURGE_TIMEOUT_MS = 300;
// Node timers overflow above 2^31-1 ms and fire almost immediately, turning a
// large finite closeTimeoutMs into a false degraded state.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
// Independent bound on unconfirmed driver write callbacks tracked by a single
// transport instance. Kept below the takeover ledger limit so a hanging driver
// converges its oldest entries to unconfirmed before saturating upper layers.
export const DEFAULT_MAX_PENDING_WRITES = 512;
// Independent bound on unreturned driver write calls for stream-backed ports
// (aligned with the 1024 upper-layer operation ledger so 512-entry confirmation
// overflow still triggers before tiny writes fill the driver queue without bound).
export const DEFAULT_MAX_IN_FLIGHT_WRITES = 1024;
// FIFO bound on recent write-failure batches kept for late driver artifacts
// (duplicate callbacks/error events and matching DisconnectedError closes).
// Older batches retire by eviction; a successful write retires only batches
// that were already registered when that write was submitted.
const MAX_TRACKED_WRITE_FAILURE_BATCHES = 32;
// Internal (non-enumerable) hand-off of real driver write completion to callers.
// `write()` still returns as soon as the OS accepts the bytes; this symbol lets
// observation code keep an accepted write unsettled until the driver callback
// proves the transfer actually finished.
const SERIAL_WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');
// Keep a stateless error sink on detached ports so late stream errors (e.g. a
// canceled binding.write rejection after close) neither crash the process with
// an unhandled 'error' event nor leak into a reopened connection.
const ignoreDetachedPortError = () => {};
const detachedPorts = new WeakSet();
const detachedErrorPorts = new WeakSet();
const HANDLE_READ_FAILURE_DISCONNECT = Symbol('skylight.serial.handleReadFailureDisconnect');
const HANDLE_DRIVER_CLOSE_START = Symbol('skylight.serial.driverCloseStart');
const HANDLE_DRIVER_CLOSE_SETTLED = Symbol('skylight.serial.driverCloseSettled');
// Drivers clear their local fd before awaiting the native close, so a failed
// close leaves later port.close() calls answering "Port is not open" while the
// OS handle may still be held. Track unconfirmed closes per path (weakly, so a
// rejected close never retains the old port) and refuse same-port reconnects
// until a driver close really succeeds.
const unconfirmedPathCloses = new Map();

function registerUnconfirmedClose(state) {
  if (state === null || state.path === null || state.unconfirmedClose !== null) return;
  const record = { path: state.path, stateRef: new WeakRef(state) };
  let records = unconfirmedPathCloses.get(state.path);
  if (records === undefined) {
    records = new Set();
    unconfirmedPathCloses.set(state.path, records);
  }
  records.add(record);
  state.unconfirmedClose = record;
}

function clearUnconfirmedClose(state) {
  const record = state?.unconfirmedClose;
  if (record === null || record === undefined) return;
  state.unconfirmedClose = null;
  const records = unconfirmedPathCloses.get(record.path);
  if (records === undefined) return;
  records.delete(record);
  if (records.size === 0) unconfirmedPathCloses.delete(record.path);
}

function hasUnconfirmedClose(path) {
  const records = unconfirmedPathCloses.get(path);
  if (records === undefined) return false;
  for (const record of [...records]) {
    const state = record.stateRef.deref();
    if (state === undefined || state.unconfirmedClose !== record) {
      records.delete(record);
      continue;
    }
    return true;
  }
  if (records.size === 0) unconfirmedPathCloses.delete(path);
  return false;
}

function closePendingError() {
  const error = new Error('串口还没有从上一次关闭中释放出来，暂时不能重新打开：请稍后再试一次；仍然失败请重新插拔设备或重启宿主。');
  error.name = 'SerialPortClosePendingError';
  error.code = 'session/close-timeout';
  error.details = { cause: 'SessionClosePending' };
  return error;
}

function isReleaseConfirmed(state) {
  if (state === null || state === undefined) return false;
  return state.releaseConfirmed === true || state.nativeCloseSeen === true;
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function errorMessageOf(error) {
  if (isObjectLike(error) && typeof error.message === 'string') return error.message;
  return String(error ?? '');
}

function createPortConnectionState(port, owner, path) {
  return {
    port,
    path: typeof path === 'string' ? path : null,
    // Weak on purpose: a driver callback that never settles must not keep a
    // closed transport alive.
    owner: new WeakRef(owner),
    writeRejected: false,
    readFailed: false,
    // Bounded recent write-failure batches: interleaved failed writes may each
    // still produce late driver artifacts, while distinct failure texts must not
    // accumulate for the whole connection lifetime.
    writeFailures: [],
    writeFailureSequence: 0,
    streamWriteRecords: [],
    disconnectNotified: false,
    readDisconnectScheduled: false,
    detached: false,
    internallyClosed: false,
    closing: false,
    driverCloseStarted: false,
    driverClosePending: false,
    driverCloseSettled: false,
    driverCloseSucceeded: false,
    driverCloseError: null,
    driverCloseLateError: null,
    driverCloseFailureNotified: false,
    driverCloseOutcome: null,
    nativeCloseSeen: false,
    releaseConfirmed: false,
    unconfirmedClose: null,
    restoreBinding: null,
    portListeners: [],
    // Bounded observation of a stream-initiated driver close: a driver that
    // never answers must not leave the session silently "connected" forever.
    closePendingTimer: null,
    closePendingSince: null,
    closePendingTimedOut: false,
    closePendingNotified: false,
    nativeCloseFd: null,
  };
}

function describeCloseError(error) {
  if (error === null || typeof error !== 'object') {
    return error === null || error === undefined ? null : { name: 'Error', message: String(error), code: null };
  }
  return {
    name: typeof error.name === 'string' ? error.name : 'Error',
    message: typeof error.message === 'string' ? error.message : String(error),
    code: typeof error.code === 'string' ? error.code : null,
  };
}

function cloneCloseState(state) {
  if (state === null || state === undefined) return null;
  return {
    ...state,
    error: state.error !== null && typeof state.error === 'object'
      ? { ...state.error }
      : (state.error ?? null),
  };
}

function noteWriteFailure(state, error, failureBatch = null) {
  if (state === null || error === null || error === undefined) return;
  // A notified batch is settled: repeated late settlements of the same write
  // must not keep adding distinct error texts to it.
  if (isObjectLike(failureBatch) && failureBatch.notified === true) return;
  state.writeRejected = true;
  let failure = state.writeFailures.find((entry) => entry.batch === failureBatch);
  if (failure === undefined) {
    if (isObjectLike(failureBatch) && failureBatch.recorded === true) return;
    state.writeFailureSequence += 1;
    failure = {
      batch: failureBatch,
      sequence: state.writeFailureSequence,
      messages: new Set(),
      errors: new WeakSet(),
      primitiveKeys: new Set(),
    };
    if (isObjectLike(failureBatch)) failureBatch.recorded = true;
    state.writeFailures.push(failure);
    if (state.writeFailures.length > MAX_TRACKED_WRITE_FAILURE_BATCHES) {
      state.writeFailures.splice(0, state.writeFailures.length - MAX_TRACKED_WRITE_FAILURE_BATCHES);
    }
  }
  failure.messages.add(errorMessageOf(error));
  if (isObjectLike(error)) failure.errors.add(error);
  else failure.primitiveKeys.add(`${typeof error}:${String(error)}`);
}

function isActiveWriteState(state) {
  return state !== null && !state.detached && !state.closing && !state.internallyClosed;
}

function isWriteFailureEvidenceState(state) {
  if (state === null || state.closing) return false;
  return !state.detached || state.internallyClosed;
}

function retireWriteFailures(state, throughSequence) {
  if (state === null) return;
  let kept = 0;
  for (const failure of state.writeFailures) {
    if (failure.sequence > throughSequence) {
      state.writeFailures[kept] = failure;
      kept += 1;
    }
  }
  state.writeFailures.length = kept;
  state.writeRejected = state.writeFailures.length > 0;
}

function scheduleIndependentReadDisconnect(state) {
  if (state === null || state.closing || state.detached
    || state.disconnectNotified || state.readDisconnectScheduled) {
    return;
  }
  state.readDisconnectScheduled = true;
  setImmediate(() => {
    state.readDisconnectScheduled = false;
    if (state.closing || state.detached || state.disconnectNotified) return;
    // A read rejection is only a synthetic loss signal; the driver-confirmed
    // close event is what proves the OS handle was handed back. While the
    // stream's own close is still waiting on the driver, let that close event
    // do the single notification instead of announcing loss and reconnecting
    // against a handle that is still held.
    // Pending or rejected driver closes do not prove the handle was released;
    // never surface a synthetic close over an unconfirmed/failed driver close.
    if (state.driverCloseStarted && !state.driverCloseSucceeded) return;
    const owner = state.owner.deref();
    if (owner === null) return;
    const handler = owner[HANDLE_READ_FAILURE_DISCONNECT];
    if (typeof handler === 'function') handler.call(owner, state);
  });
}

function noteReadFailure(state, error) {
  if (state === null || error === null || error === undefined) return;
  if (isObjectLike(error) && error.canceled === true) return;
  state.readFailed = true;
  // SerialPortStream may already be closing (for example a non-canceled write
  // failure closed the binding first), so its read failure would never emit a
  // second disconnected close. Surface the read loss on our own, once.
  scheduleIndependentReadDisconnect(state);
}

function isWriteFailureArtifact(state, error) {
  if (state === null) return false;
  const objectLike = isObjectLike(error);
  const key = objectLike ? null : `${typeof error}:${String(error)}`;
  return state.writeFailures.some((failure) => (
    objectLike ? failure.errors.has(error) : failure.primitiveKeys.has(key)
  ));
}

function claimWriteErrorNotification(state, failureBatch = null) {
  if (state === null) return false;
  if (!isObjectLike(failureBatch)) return true;
  if (failureBatch.notified === true) return false;
  failureBatch.notified = true;
  return true;
}

function shouldForwardClose(state, disconnectError) {
  if (state === null) return true;
  if (state.closing) return true;
  const disconnected = isObjectLike(disconnectError) && disconnectError.disconnected === true;
  if (disconnected) {
    const message = errorMessageOf(disconnectError);
    // A read failure is an independent disconnect even when the stream was
    // already destroyed by an earlier write rejection.
    if (state.readFailed) return true;
    // Non-canceled write failures make SerialPortStream close the binding and
    // emit close(DisconnectedError) with the write failure message; that close
    // belongs to an active write failure batch and must not masquerade as a
    // disconnect. Retired or evicted batch texts no longer suppress a close.
    if (state.writeRejected
      && state.writeFailures.some((failure) => failure.messages.has(message))) {
      return false;
    }
    return true;
  }
  // Node's Writable autoDestroy close after a write rejection carries no
  // DisconnectedError. Real driver closes arrive through SerialPortStream's
  // close(), which passes its disconnectError argument.
  if (state.writeRejected && state.port !== null && state.port.destroyed === true) return false;
  return true;
}

function takeUnassignedStreamRecords(state, count) {
  const records = [];
  if (state !== null) {
    for (const record of state.streamWriteRecords) {
      if (record.assigned === true) continue;
      record.assigned = true;
      records.push(record);
      if (records.length >= count) break;
    }
  }
  while (records.length < count) {
    records.push({ callback: null, error: null, assigned: true });
  }
  return records;
}

function markStreamRecordFailure(record, error, failureBatch) {
  if (record.error !== null && record.error !== undefined) return;
  record.error = error;
  record.failure = failureBatch;
}

function noteStreamWriteFailure(state, error, records) {
  const failureBatch = {};
  if (state !== null) {
    noteWriteFailure(state, error, failureBatch);
    // Mark only the current write batch and still-unassigned queued records.
    // An already assigned record can be an earlier successful write whose
    // Writable callback is still pending; it must not inherit this batch's error.
    for (const record of state.streamWriteRecords) {
      if (record.error !== null && record.error !== undefined) continue;
      if (record.assigned === true && !records.includes(record)) continue;
      markStreamRecordFailure(record, error, failureBatch);
    }
  }
  for (const record of records) {
    markStreamRecordFailure(record, error, failureBatch);
  }
  return failureBatch;
}

function watchPendingDriverWrite(result, state, records, callback) {
  // Keep the pending driver promise's handlers in a scope that does not also
  // capture `port` or a strong `callback` (the Writable callback is bound to
  // the stream). The Writable callback is held weakly so a hung binding write
  // rejected after an internal close does not retain the old port.
  const callbackRef = new WeakRef(callback);
  const settleWritable = (error) => {
    const liveCallback = callbackRef.deref();
    if (typeof liveCallback === 'function') liveCallback(error);
  };
  result.then(
    () => settleWritable(null),
    (error) => {
      if (state !== null && state.detached) {
        // The transport already detached this stream. Let Writable's own
        // error path retire its buffered chunks instead of draining them
        // into a restored _write on a closed port.
        settleWritable(error);
        return;
      }
      noteStreamWriteFailure(state, error, records);
      // Keep Node's Writable alive: the failure is reported once through the
      // write completion/onError path, not as a destroyed stream/close.
      settleWritable(null);
    },
  );
}

function performSerialStreamWrite(state, port, data, encoding, callback, records) {
  // A record already marked failed must settle even if a read failure closed
  // the stream before this queued batch reached _write/_writev; waiting for a
  // future 'open' on a retired port would leave its completion hanging.
  const failed = records.find((record) => record.error !== null && record.error !== undefined);
  if (failed !== undefined) {
    for (const record of records) {
      markStreamRecordFailure(record, failed.error, failed.failure ?? null);
    }
    queueMicrotask(() => callback(null));
    return;
  }
  if (!port.isOpen || !port.port) {
    port.once('open', () => performSerialStreamWrite(state, port, data, encoding, callback, records));
    return;
  }
  let result;
  try {
    result = port.port.write(data);
  } catch (error) {
    noteStreamWriteFailure(state, error, records);
    queueMicrotask(() => callback(null));
    return;
  }
  if (result !== null && result !== undefined && typeof result.then === 'function') {
    watchPendingDriverWrite(result, state, records, callback);
  } else {
    queueMicrotask(() => callback(null));
  }
}

// Observe binding read rejections and take over stream writes before
// @serialport/stream turns a write rejection into Writable error/destroy/close.
function installBindingFailureTracking(port, state) {
  if (port === null || typeof port !== 'object') return null;
  const binding = port.port !== null && typeof port.port === 'object' ? port.port : null;
  if (binding === null) return null;
  // Keep only the weak owner reference in these callbacks: a pending driver
  // write rejection must not retain a closed transport through a strong hook.
  const notifyOwner = (symbol, ...args) => {
    const owner = state?.owner?.deref?.();
    if (owner === null || owner === undefined) return;
    const handler = owner[symbol];
    if (typeof handler === 'function') handler.call(owner, state, ...args);
  };
  const originalRead = typeof binding.read === 'function' ? binding.read : null;
  const originalClose = typeof binding.close === 'function' ? binding.close : null;
  const originalPortWrite = typeof port.write === 'function' ? port.write : null;
  const originalWrite = typeof port._write === 'function' ? port._write : null;
  const originalWritev = typeof port._writev === 'function' ? port._writev : null;
  const canHandleStreamWrites = typeof binding.write === 'function'
    && originalPortWrite !== null
    && originalWrite !== null;
  let trackedRead = null;
  let trackedClose = null;
  let trackedPortWrite = null;
  let trackedWrite = null;
  let trackedWritev = null;
  const restore = () => {
    if (trackedRead !== null && binding.read === trackedRead) binding.read = originalRead;
    if (trackedClose !== null && binding.close === trackedClose) binding.close = originalClose;
    if (trackedPortWrite !== null && port.write === trackedPortWrite) port.write = originalPortWrite;
    if (trackedWrite !== null && port._write === trackedWrite) port._write = originalWrite;
    if (trackedWritev !== null && port._writev === trackedWritev) port._writev = originalWritev;
  };
  try {
    if (originalClose !== null) {
      trackedClose = function trackedBindingClose(...args) {
        const priorFailure = state.driverCloseSettled && !state.driverCloseSucceeded
          ? state.driverCloseError
          : null;
        state.driverCloseStarted = true;
        state.driverClosePending = true;
        state.driverCloseSettled = false;
        state.driverCloseSucceeded = false;
        state.driverCloseError = null;
        state.driverCloseLateError = null;
        state.driverCloseFailureNotified = false;
        registerUnconfirmedClose(state);
        const recordedError = (error) => (
          priorFailure !== null && isPortAlreadyClosedError(error) ? priorFailure : error
        );
        const settleLateRejection = (effectiveError) => {
          // A native close event that arrived before this promise settled is
          // already a terminal release. Keep the released state and only keep
          // the late rejection as diagnostic metadata.
          state.driverCloseSettled = true;
          state.driverCloseSucceeded = true;
          state.driverCloseError = null;
          state.driverCloseLateError = effectiveError;
          clearUnconfirmedClose(state);
          notifyOwner(HANDLE_DRIVER_CLOSE_SETTLED, { ok: true, lateError: effectiveError });
        };
        notifyOwner(HANDLE_DRIVER_CLOSE_START);
        let result;
        try {
          result = originalClose.apply(this, args);
        } catch (error) {
          const effectiveError = recordedError(error);
          state.driverClosePending = false;
          if (isReleaseConfirmed(state)) {
            settleLateRejection(effectiveError);
            throw effectiveError;
          }
          state.driverCloseSettled = true;
          state.driverCloseSucceeded = false;
          state.driverCloseError = effectiveError;
          notifyOwner(HANDLE_DRIVER_CLOSE_SETTLED, { ok: false, error: effectiveError });
          throw effectiveError;
        }
        state.driverCloseOutcome = Promise.resolve(result).then(
          () => {
            state.driverClosePending = false;
            state.driverCloseSettled = true;
            state.driverCloseSucceeded = true;
            clearUnconfirmedClose(state);
            notifyOwner(HANDLE_DRIVER_CLOSE_SETTLED, { ok: true });
            return { ok: true };
          },
          (error) => {
            const effectiveError = recordedError(error);
            state.driverClosePending = false;
            if (isReleaseConfirmed(state)) {
              settleLateRejection(effectiveError);
              return { ok: true, lateError: effectiveError };
            }
            state.driverCloseSettled = true;
            state.driverCloseSucceeded = false;
            state.driverCloseError = effectiveError;
            notifyOwner(HANDLE_DRIVER_CLOSE_SETTLED, { ok: false, error: effectiveError });
            return { ok: false, error: effectiveError };
          },
        );
        return result;
      };
      binding.close = trackedClose;
    }
    if (originalRead !== null) {
      trackedRead = function trackedBindingRead(...args) {
        const result = originalRead.apply(this, args);
        if (result !== null && result !== undefined && typeof result.then === 'function') {
          result.then(undefined, (error) => noteReadFailure(state, error));
        }
        return result;
      };
      binding.read = trackedRead;
    }
    if (canHandleStreamWrites) {
      trackedPortWrite = function trackedPortWrite(data, encoding, callback) {
        if (typeof encoding === 'function') {
          const record = { callback: encoding, error: null, assigned: false };
          state.streamWriteRecords.push(record);
          const wrapped = (error) => {
            const index = state.streamWriteRecords.indexOf(record);
            if (index >= 0) state.streamWriteRecords.splice(index, 1);
            if (typeof record.callback !== 'function') return;
            if (record.error !== null && record.error !== undefined) record.callback(record.error, record.failure ?? null);
            else if (error !== null && error !== undefined && record.detachedFailureBatch !== null && record.detachedFailureBatch !== undefined) {
              record.callback(error, record.detachedFailureBatch);
            } else record.callback(error);
          };
          return originalPortWrite.call(this, data, wrapped);
        }
        if (typeof callback === 'function') {
          const record = { callback, error: null, assigned: false };
          state.streamWriteRecords.push(record);
          const wrapped = (error) => {
            const index = state.streamWriteRecords.indexOf(record);
            if (index >= 0) state.streamWriteRecords.splice(index, 1);
            if (typeof record.callback !== 'function') return;
            if (record.error !== null && record.error !== undefined) record.callback(record.error, record.failure ?? null);
            else if (error !== null && error !== undefined && record.detachedFailureBatch !== null && record.detachedFailureBatch !== undefined) {
              record.callback(error, record.detachedFailureBatch);
            } else record.callback(error);
          };
          return originalPortWrite.call(this, data, encoding, wrapped);
        }
        return originalPortWrite.call(this, data, encoding, callback);
      };
      port.write = trackedPortWrite;
      trackedWrite = function trackedStreamWrite(data, encoding, callback) {
        const records = takeUnassignedStreamRecords(state, 1);
        performSerialStreamWrite(state, port, data, encoding, callback, records);
      };
      port._write = trackedWrite;
      if (originalWritev !== null) {
        trackedWritev = function trackedStreamWritev(chunks, callback) {
          const records = takeUnassignedStreamRecords(state, chunks.length);
          const data = Buffer.concat(chunks.map((entry) => (
            Buffer.isBuffer(entry.chunk) ? entry.chunk : Buffer.from(entry.chunk)
          )));
          performSerialStreamWrite(state, port, data, 'binary', callback, records);
        };
        port._writev = trackedWritev;
      }
    }
  } catch {
    restore();
    return null;
  }
  return restore;
}

function toTransportError(error, fallbackCode = 'session/transport-failed') {
  let value;
  if (error instanceof Error) {
    value = error;
  } else if (error !== null && typeof error === 'object') {
    value = new Error(typeof error.message === 'string' ? error.message : String(error));
    if (typeof error.name === 'string') value.name = error.name;
    if (typeof error.code === 'string' && error.code.length > 0) value.code = error.code;
  } else {
    value = new Error(String(error ?? 'Serial transport failed'));
  }
  if (typeof value.code !== 'string' || value.code.length === 0) value.code = fallbackCode;
  return value;
}

function toChunk(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value !== null && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data);
  }
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.from(String(value ?? ''));
}

/**
 * Transport seam for the serial session. Tests inject a fake implementation
 * with the same methods; `SerialPortTransport` is the real one.
 */
export class SerialTransport {
  async open() {
    throw new Error('SerialTransport.open must be implemented');
  }

  async close() {
    throw new Error('SerialTransport.close must be implemented');
  }

  onData() {
    throw new Error('SerialTransport.onData must be implemented');
  }

  onError() {
    throw new Error('SerialTransport.onError must be implemented');
  }

  onClose() {
    throw new Error('SerialTransport.onClose must be implemented');
  }

  async setSignals() {
    throw new Error('SerialTransport.setSignals must be implemented');
  }

  async update() {
    throw new Error('SerialTransport.update must be implemented');
  }

  async write() {
    throw new Error('SerialTransport.write must be implemented');
  }
}

function invokeCallbackMethod(target, method, args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };

    let result;
    try {
      result = target[method](...args, done);
    } catch (error) {
      reject(error);
      return;
    }

    if (result !== null && result !== undefined && typeof result.then === 'function') {
      result.then(() => done(), done);
    }
  });
}

function isPortAlreadyClosedError(error) {
  if (error === null || typeof error !== 'object') return false;
  if (error.code === 'port/not-open') return true;
  return error.message === 'Port is not open' || error.message === 'Serial port is not open';
}

function annotateOpenFailure(closeError, openError) {
  if (closeError !== null && typeof closeError === 'object') {
    const details = closeError.details !== null && typeof closeError.details === 'object'
      ? { ...closeError.details }
      : {};
    if (details.cause === undefined) {
      const openCause = openError?.details?.cause;
      if (typeof openCause === 'string' && openCause !== '') details.cause = openCause;
    }
    if (typeof openError?.code === 'string') details.openErrorCode = openError.code;
    if (typeof openError?.message === 'string') details.openErrorMessage = openError.message;
    closeError.details = details;
  }
  return closeError;
}

function isBackpressurableStream(port) {
  return port !== null
    && typeof port === 'object'
    && typeof port.writableLength === 'number'
    && typeof port.writableHighWaterMark === 'number'
    && port.writableHighWaterMark > 0;
}

function driverBackpressureError(message, details) {
  const error = new Error(message);
  error.name = 'SerialWriteBackpressureError';
  error.code = 'session/write-failed';
  error.details = { ...details, submitted: false };
  return error;
}

function portClosedDuringOpenError() {
  const error = new Error('Serial port was closed before open finished');
  error.name = 'SerialPortOpenClosedError';
  error.code = 'port/open-failed';
  error.details = { cause: 'PortClosedDuringOpen' };
  return error;
}

function closeTimeoutError(cause) {
  // The message is what the user sees when the OS never gave the handle back;
  // it must not read like a successful disconnect.
  const error = new Error('Serial port close timed out; the operating system still holds the handle');
  error.name = 'SerialPortCloseTimeoutError';
  error.code = 'session/close-timeout';
  // 机器与日志要分得清「句柄没交还」和「端口打不开」，所以原因随错误走。
  error.details = { cause: 'SessionClosePending' };
  if (cause !== undefined) error.cause = cause;
  return error;
}

/** Resolve with a bounded wait, falling back when the promise does not settle. */
function raceTimeout(promise, timeoutMs, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    timer.unref?.();
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    promise.then(done, () => done(fallback));
  });
}

/**
 * Real serialport transport. Opening explicitly disables DTR and RTS so an
 * ESP32 attached to the port is not reset and is not pulled into download mode.
 *
 * Closing means "let go now": the received-but-undelivered backlog is discarded
 * before the close, and the port reference is only dropped once the operating
 * system really released the handle.
 */
export class SerialPortTransport extends SerialTransport {
  #port = null;
  // One close at a time. Kept after a timeout, because the handle is still ours
  // and a second close must not be reported as a release.
  #closeRun = null;
  #closeError = null;
  #handleHeld = false;
  #openAttempt = null;
  #dataListeners = new Set();
  #errorListeners = new Set();
  #closeListeners = new Set();
  #closePendingListeners = new Set();
  #closeFailedListeners = new Set();
  #closeState = null;
  #pendingWriteFailures = new Set();
  #driverWriteState = { inFlight: 0 };
  #connection = null;
  closeTimeoutMs;
  maxPendingWrites;
  maxInFlightWrites;

  constructor({
    path,
    baudRate = DEFAULT_BAUD_RATE,
    dataBits,
    parity,
    stopBits,
    flow,
    rts = false,
    dtr = false,
    SerialPortClass = NativeSerialPort,
    SerialPort: InjectedSerialPort,
    serialPort: InjectedSerialPortLowercase,
    SerialPortFactory,
    portFactory,
    nativePurge = purgeNativeSerialInput,
    closeTimeoutMs = 1800,
    maxPendingWrites = DEFAULT_MAX_PENDING_WRITES,
    maxInFlightWrites = DEFAULT_MAX_IN_FLIGHT_WRITES,
  } = {}) {
    super();
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError('SerialPortTransport requires a non-empty path');
    }
    if (!Number.isFinite(closeTimeoutMs) || closeTimeoutMs <= 0) {
      throw new TypeError('SerialPortTransport closeTimeoutMs must be a positive number');
    }
    if (!Number.isSafeInteger(maxPendingWrites) || maxPendingWrites <= 0) {
      throw new TypeError('SerialPortTransport maxPendingWrites must be a positive integer');
    }
    if (!Number.isSafeInteger(maxInFlightWrites) || maxInFlightWrites <= 0) {
      throw new TypeError('SerialPortTransport maxInFlightWrites must be a positive integer');
    }
    if (typeof nativePurge !== 'function') {
      throw new TypeError('SerialPortTransport nativePurge must be a function');
    }
    this.path = path;
    this.baudRate = baudRate;
    this.dataBits = Number.isInteger(dataBits) ? dataBits : null;
    this.parity = typeof parity === 'string' ? parity : null;
    this.stopBits = Number.isInteger(stopBits) ? stopBits : null;
    this.flow = flow === 'rtscts' || flow === 'none' ? flow : null;
    this.rts = rts === true;
    this.dtr = dtr === true;
    this.SerialPortClass = InjectedSerialPort ?? InjectedSerialPortLowercase ?? SerialPortClass;
    this.portFactory = SerialPortFactory ?? portFactory ?? null;
    this.nativePurge = nativePurge;
    this.closeTimeoutMs = Math.min(closeTimeoutMs, MAX_TIMER_DELAY_MS);
    this.maxPendingWrites = maxPendingWrites;
    this.maxInFlightWrites = maxInFlightWrites;
    this.#resetCloseState('idle');
  }

  #resetCloseState(status) {
    this.#closeState = {
      status,
      path: this.path,
      pending: false,
      degraded: false,
      timedOut: false,
      released: false,
      timeoutMs: this.closeTimeoutMs,
      startedAt: null,
      error: null,
    };
  }

  #setCloseState(patch) {
    if (this.#closeState === null) this.#resetCloseState('idle');
    this.#closeState = cloneCloseState({ ...this.#closeState, ...patch });
  }

  /** Current bounded close-pending/degraded view of the transport. */
  getCloseState() {
    return cloneCloseState(this.#closeState);
  }

  get closeState() {
    return this.getCloseState();
  }

  get closePending() {
    return this.#closeState?.pending === true;
  }

  get degraded() {
    return this.#closeState?.degraded === true;
  }

  onClosePending(listener) {
    if (typeof listener !== 'function') throw new TypeError('onClosePending requires a function');
    this.#closePendingListeners.add(listener);
    return () => this.#closePendingListeners.delete(listener);
  }

  onCloseFailed(listener) {
    if (typeof listener !== 'function') throw new TypeError('onCloseFailed requires a function');
    this.#closeFailedListeners.add(listener);
    return () => this.#closeFailedListeners.delete(listener);
  }

  #clearClosePendingWatchdog(state) {
    if (state === null || state === undefined) return;
    if (state.closePendingTimer !== null) {
      clearTimeout(state.closePendingTimer);
      state.closePendingTimer = null;
    }
  }

  [HANDLE_DRIVER_CLOSE_START](state) {
    this.#onDriverCloseStart(state);
  }

  [HANDLE_DRIVER_CLOSE_SETTLED](state, outcome) {
    this.#onDriverCloseSettled(state, outcome);
  }

  #isCurrentConnectionState(state) {
    return state !== null
      && state !== undefined
      && this.#connection === state
      && this.#port !== null
      && state.port === this.#port;
  }

  #onDriverCloseStart(state) {
    // A late close start from a previous connection (after this transport
    // reopened a new port) must not overwrite the current connection's close
    // metadata or arm a watchdog for a handle this transport no longer owns.
    if (!this.#isCurrentConnectionState(state)) return;
    this.#clearClosePendingWatchdog(state);
    const startedAt = Date.now();
    this.#setCloseState({
      status: 'close-pending',
      pending: true,
      degraded: false,
      timedOut: false,
      released: false,
      startedAt,
      error: null,
    });
    if (state === null || state.driverCloseSettled || state.closing || state.detached) return;
    state.closePendingSince = startedAt;
    state.closePendingTimedOut = false;
    state.closePendingNotified = false;
    state.nativeCloseFd = state.nativeCloseFd ?? this.#nativeFdOf(state.port);
    state.closePendingTimer = setTimeout(() => {
      state.closePendingTimer = null;
      this.#onDriverClosePendingTimeout(state);
    }, this.closeTimeoutMs);
    state.closePendingTimer.unref?.();
  }

  #onDriverClosePendingTimeout(state) {
    if (!this.#isCurrentConnectionState(state)) return;
    if (state === null || state.detached || state.closing || state.disconnectNotified) return;
    if (state.driverCloseSettled) return;
    if (!state.driverCloseStarted || !state.driverClosePending) return;
    state.closePendingTimedOut = true;
    if (state.closePendingNotified) return;
    state.closePendingNotified = true;
    this.#setCloseState({
      status: 'degraded',
      pending: true,
      degraded: true,
      timedOut: true,
      released: false,
      startedAt: state.closePendingSince ?? Date.now(),
    });
    if (state.port !== null) this.#abortPendingIo(state.port, state.nativeCloseFd);
    for (const listener of [...this.#closePendingListeners]) {
      try {
        listener(this.getCloseState());
      } catch {
        // A degraded-state observer must not break close bookkeeping.
      }
    }
  }

  #onDriverCloseSettled(state, outcome) {
    this.#clearClosePendingWatchdog(state);
    if (this.#isCurrentConnectionState(state)) {
      if (outcome?.ok === true || isReleaseConfirmed(state)) {
        if (state !== null) {
          state.driverCloseSucceeded = true;
          state.driverCloseError = null;
        }
        this.#setCloseState({
          status: 'released',
          pending: false,
          degraded: false,
          timedOut: false,
          released: true,
          startedAt: null,
          error: null,
        });
        return;
      }
      this.#setCloseState({
        status: 'failed',
        pending: false,
        degraded: false,
        timedOut: false,
        released: false,
        startedAt: null,
        error: describeCloseError(outcome?.error ?? closePendingError()),
      });
      this.#notifyCloseFailed(state);
      return;
    }
    // An explicit close can time out and detach the connection while the
    // driver still owns the same unconfirmed handle. Surface a late real
    // rejection once for that still-held handle without changing the
    // already-settled timeout result or releasing the handle. Settlements
    // belonging to a superseded or already released connection stay ignored.
    if (outcome?.ok !== false || state === null) return;
    if (isReleaseConfirmed(state)) return;
    if (this.#port === null || this.#port !== state.port) return;
    if (this.#handleHeld !== true) return;
    if (this.#connection !== null && this.#connection !== state) return;
    this.#setCloseState({
      status: 'failed',
      pending: false,
      degraded: false,
      timedOut: false,
      released: false,
      startedAt: null,
      error: describeCloseError(outcome.error ?? closePendingError()),
    });
    this.#notifyCloseFailed(state);
  }

  #notifyCloseFailed(state) {
    if (state !== null) {
      if (state.driverCloseFailureNotified) return;
      state.driverCloseFailureNotified = true;
    }
    for (const listener of [...this.#closeFailedListeners]) {
      try {
        listener(this.getCloseState());
      } catch {
        // A failed-close observer must not break close bookkeeping.
      }
    }
  }

  get isOpen() {
    if (this.#port === null) return false;
    const state = this.#connection;
    // A driver-confirmed close means the handle is no longer held even if the
    // close listener is called before the close promise bookkeeping finishes.
    if (state !== null && (state.releaseConfirmed
      || (state.driverCloseSettled && state.driverCloseSucceeded))) {
      return false;
    }
    // A close that timed out keeps the OS handle, so reporting "closed" here is
    // exactly the lie that leaves the port locked behind a finished session.
    return this.#handleHeld || this.#port.isOpen === true;
  }

  async open() {
    // 这个守卫只对**同一个** transport 实例有意义：上一次关闭超时把 port 对象
    // 与 OS 句柄留在实例上，此时是「再 open 同一实例」。生产里服务每次 open 都走
    // transportFactory 新建一个 transport（serial-service.js 默认 / index.js 注入），
    // 新实例的 #port 是 null，这段永远进不来——它不覆盖生产路径，别拿它当生产的闸。
    if (this.#port !== null) {
      if (!this.#handleHeld) return;
      // A timed-out close keeps the port object (and the OS handle) on purpose.
      // Returning quietly would let a caller "reopen" a session into a state it
      // reports as connected while no port was opened at all, so say it plainly.
      // The wording avoids "driver/busy/access denied" on purpose: the session
      // maps those words to other open-error codes that would blame the wrong
      // cause (host/serial-session.js OPEN_ERROR_PATTERNS).
      throw closePendingError();
    }
    // Same-port reconnect from another transport is also held back until the
    // previous handle is confirmed released by a successful driver close.
    if (hasUnconfirmedClose(this.path)) throw closePendingError();

    const options = createSerialOpenOptions({
      path: this.path,
      baudRate: this.baudRate,
      dataBits: this.dataBits,
      parity: this.parity,
      stopBits: this.stopBits,
      rtscts: this.flow === null ? null : this.flow === 'rtscts',
    });
    const port = this.portFactory === null
      ? new this.SerialPortClass(options)
      : this.portFactory(options);
    // A detached port cannot safely be reused: a SerialPort stream may still
    // carry pending binding promises/internal state, and a duck-typed port
    // without off/removeListener cannot drop prior listeners or close hooks.
    if (detachedPorts.has(port)) {
      const error = new Error('Cannot reopen a previously detached serial port instance; return a new port instance from portFactory');
      error.name = 'SerialPortReuseError';
      error.code = 'session/port-reused';
      error.details = { cause: 'DetachedPortReused' };
      throw error;
    }
    this.#port = port;
    this.#driverWriteState = { inFlight: 0 };
    const state = createPortConnectionState(port, this, this.path);
    this.#connection = state;
    this.#resetCloseState('open');

    const onData = (chunk) => {
      if (this.#port !== port) return;
      for (const listener of this.#dataListeners) listener(chunk);
    };
    const onError = (error) => {
      // A driver-confirmed internal close releases #port, but a late
      // independent error on that closed port still belongs to this transport
      // until a new connection replaces it.
      if (this.#port !== port && !(state.internallyClosed && this.#port === null)) return;
      if (isWriteFailureArtifact(state, error)) return;
      for (const listener of this.#errorListeners) listener(error);
    };
    const onClose = (disconnectError) => {
      if (this.#port !== port) return;
      state.nativeCloseSeen = true;
      if (!shouldForwardClose(state, disconnectError)) return;
      if (state.disconnectNotified) return;
      state.disconnectNotified = true;
      state.releaseConfirmed = true;
      clearUnconfirmedClose(state);
      this.#clearClosePendingWatchdog(state);
      this.#setCloseState({
        status: 'released',
        pending: false,
        degraded: false,
        timedOut: false,
        released: true,
        startedAt: null,
        error: null,
      });
      // Clear the held-handle view before listeners run so onClose observes the
      // driver-confirmed state (isOpen === false) rather than a transient true.
      this.#handleHeld = false;
      if (!state.closing && this.#closeRun === null) {
        // Driver-confirmed close initiated by the stream itself (e.g. a read
        // failure), including while open() is still waiting for configure:
        // drop the held port and restore wrappers before notifying so the old
        // handle is really released and collectable once close returns.
        this.#releaseInternallyClosedPort(port, state);
      } else {
        // An explicit or takeover close confirms release before the outer
        // close continuation runs. Retire the stream now so a listener that
        // synchronously reopens another transport cannot receive the old
        // stream from its factory and reach binding.open.
        this.#detachPortListeners(port, state);
        this.#markPortRetired(port);
      }
      this.#notifyCloseListeners();
    };
    const canAttachPortListeners = typeof port.on === 'function';
    // Stream-backed ports start pulling _read as soon as 'data' is attached, so
    // their listener is deferred until binding interception is installed.
    // Push-style injected ports without a stream read mechanism can emit their
    // first packets before open resolves and need the listener immediately.
    const hasStreamReadMechanism = typeof port._read === 'function'
      || (port.port !== null && typeof port.port === 'object' && typeof port.port.read === 'function');
    const attachDataBeforeOpen = canAttachPortListeners && !hasStreamReadMechanism;
    if (canAttachPortListeners) {
      port.on('error', onError);
      port.on('close', onClose);
      state.portListeners = [
        ['error', onError],
        ['close', onClose],
      ];
      if (attachDataBeforeOpen) {
        port.on('data', onData);
        state.portListeners.push(['data', onData]);
      }
    }

    const openAttempt = Promise.withResolvers();
    this.#openAttempt = openAttempt.promise;
    let openFailure = null;
    try {
      await invokeCallbackMethod(port, 'open', []);
      if (isReleaseConfirmed(state) || state.detached || this.#port !== port) {
        throw portClosedDuringOpenError();
      }
      // The driver accepted the open and handed us the handle before configure.
      this.#handleHeld = true;
      state.restoreBinding = installBindingFailureTracking(port, state);
      if (canAttachPortListeners && !attachDataBeforeOpen) {
        port.on('data', onData);
        state.portListeners.push(['data', onData]);
      }
      await invokeCallbackMethod(port, 'set', [{ dtr: this.dtr, rts: this.rts }]);
      if (isReleaseConfirmed(state) || state.detached || this.#port !== port) {
        // A confirmed close arrived while configure was pending. Finish the
        // release instead of reporting a successful open on a dead stream.
        if (this.#port === port) {
          this.#releaseInternallyClosedPort(port, state);
        } else {
          this.#detachPortListeners(port, state);
        }
        throw portClosedDuringOpenError();
      }
    } catch (error) {
      openFailure = error;
    } finally {
      if (this.#openAttempt === openAttempt.promise) this.#openAttempt = null;
      openAttempt.resolve();
    }
    if (openFailure !== null) {
      // 打不开是端口/驱动的事，与「句柄没交还」是两件事。
      if (openFailure !== null && typeof openFailure === 'object' && openFailure.details === undefined) {
        openFailure.details = { cause: 'PortOpenFailed' };
      }
      this.#detachPortListeners(port, state);
      // Keep the real close result: a failed close leaves the handle held and
      // must be shared by every later close() rather than swallowed here.
      // A confirmed close during open already released this port and may have
      // let a recovery attempt replace #port; never close that newer port.
      let closeError = null;
      if (this.#port === port) {
        try {
          await this.close();
        } catch (error) {
          closeError = error;
        }
      }
      if (closeError !== null) {
        if (isPortAlreadyClosedError(closeError)) {
          if (this.#port === port) {
            this.#port = null;
            if (this.#connection !== null && this.#connection.port === port) this.#connection = null;
            this.#handleHeld = false;
            this.#closeRun = null;
            this.#closeError = null;
            this.#driverWriteState = { inFlight: 0 };
          }
        } else {
          throw annotateOpenFailure(closeError, openFailure);
        }
      }
      throw openFailure;
    }
  }

  async close() {
    // A close requested while open() is still negotiating must wait for that
    // attempt to settle; otherwise a late open completion could leave a new OS
    // handle behind a close that already reported success. Pin the attempt and
    // port this call owns so a newer connection opened from onClose while we
    // wait is never mistaken for the old target.
    const pendingOpen = this.#openAttempt;
    const requestedPort = this.#port;
    if (pendingOpen !== null) {
      try {
        await pendingOpen;
      } catch {
        // open() failures are reported by open(); close handles the real handle state.
      }
    }
    if (pendingOpen !== null && this.#port !== null && this.#port !== requestedPort) {
      // While waiting, a newer connection replaced the port (for example it
      // was opened synchronously from onClose). This close owns only the
      // port/attempt it observed at call time.
      return;
    }
    const port = this.#port;
    if (port === null) {
      // Internal read-loss cleanup already released #port; still drain any
      // residual write-confirmation ledger so callers get settled completions.
      this.#failPendingWrites();
      return;
    }
    const state = this.#connection !== null && this.#connection.port === port ? this.#connection : null;
    // The stream's own close on a read failure may already be waiting on the
    // driver. Re-sending port.close() there would only produce "Port is not
    // open" while the handle is still held, so wait for that driver-confirmed
    // close instead and report the same timeout honestly if it never finishes.
    const internalCloseInFlight = state !== null
      && !state.closing
      && !state.nativeCloseSeen
      && state.driverCloseStarted
      && (state.driverClosePending || state.driverCloseSucceeded);
    const priorCloseFailure = state !== null
      && state.driverCloseSettled
      && !state.driverCloseSucceeded;
    if (state !== null) {
      // An active close owns the bounded wait from here on.
      this.#clearClosePendingWatchdog(state);
      state.closing = true;
    }
    try {
      this.#failPendingWrites();

      if (state !== null && isReleaseConfirmed(state)) {
        // A native close event already confirmed the release (possibly while
        // the caller was waiting inside the pre-close flush). Never resurrect
        // the held handle or rethrow the old close error after this point.
        this.#confirmReleasedHandle(port, state);
        this.#detachPortListeners(port, state);
        return;
      }

      if (this.#closeRun !== null) {
        // A close that timed out left the handle with the OS. Re-sending close is
        // pointless (serialport already cleared its fd) and reporting success
        // would be false, so the retry gets the same honest rejection. Once the
        // driver lets go, the port reference is dropped and this call succeeds.
        if (this.#closeError !== null) throw this.#closeError;
        try {
          await this.#closeRun;
          return;
        } catch (error) {
          if (state !== null && isReleaseConfirmed(state)) {
            this.#confirmReleasedHandle(port, state);
            this.#detachPortListeners(port, state);
            return;
          }
          if (this.#port === port) {
            this.#closeError = error;
            this.#handleHeld = true;
          }
          throw error;
        }
      }

      if (priorCloseFailure && port.isOpen !== true) {
        // The driver already rejected close and serialport cleared its local fd
        // before awaiting it. A second port.close() would only answer "Port is
        // not open", which must not turn the earlier rejection into a release.
        const error = state.driverCloseError ?? closePendingError();
        this.#closeError = error;
        this.#handleHeld = true;
        throw error;
      }

      // The binding clears its own fd the moment close starts, so the native
      // handle has to be captured first or a timed-out close has nothing to retry.
      const nativeFd = this.#nativeFdOf(port);
      const priorCloseFailureError = priorCloseFailure ? state.driverCloseError : null;
      this.#closeRun = internalCloseInFlight
        ? this.#waitForInFlightDriverClose(port, nativeFd, state)
        : this.#closePort(port, nativeFd, state);
      try {
        await this.#closeRun;
      } catch (error) {
        if (state !== null && isReleaseConfirmed(state)) {
          // A native close event already released the handle while this close
          // was in flight (for example during the flush window). Complete the
          // release instead of reviving isOpen and failing forever on the old
          // error.
          this.#confirmReleasedHandle(port, state);
        } else {
          // A retry that answers "Port is not open" after an earlier rejected
          // close is not proof of release; keep surfacing the original failure.
          const effectiveError = priorCloseFailureError !== null && isPortAlreadyClosedError(error)
            ? priorCloseFailureError
            : error;
          // A stale attempt whose port was already replaced must not rewrite
          // the new connection's close metadata or revive its held-handle bit.
          if (this.#port === port) {
            this.#closeError = effectiveError;
            this.#handleHeld = true;
            this.#setCloseState({
              status: 'failed',
              pending: false,
              degraded: false,
              timedOut: false,
              released: false,
              startedAt: null,
              error: describeCloseError(effectiveError),
            });
          }
          throw effectiveError;
        }
      } finally {
        this.#detachPortListeners(port, state);
      }
      if (this.#port === port) {
        this.#port = null;
        this.#handleHeld = false;
        this.#closeRun = null;
        this.#closeError = null;
        this.#driverWriteState = { inFlight: 0 };
      }
      if (this.#connection !== null && this.#connection.port === port) this.#connection = null;
    } finally {
      if (state !== null) state.closing = false;
    }
  }

  #notifyCloseListeners() {
    for (const listener of [...this.#closeListeners]) {
      try {
        listener();
      } catch {
        // A close observer must not break release bookkeeping.
      }
    }
  }

  #confirmReleasedHandle(port, state) {
    if (state !== null) {
      clearUnconfirmedClose(state);
      this.#clearClosePendingWatchdog(state);
      state.releaseConfirmed = true;
      state.driverClosePending = false;
      state.driverCloseSettled = true;
      state.driverCloseSucceeded = true;
      state.driverCloseError = null;
    }
    // A re-entrant close may already have released this port (or reopened a
    // new connection) before an outer close finishes. Only the attempt that
    // still owns the port may update the global close metadata.
    if (this.#port !== port) return;
    // Retire the old connection before clearing #port so a queued reopen can
    // never reuse a stream that still carries this connection's listeners or
    // pending driver promises.
    this.#detachPortListeners(port, state);
    this.#setCloseState({
      status: 'released',
      pending: false,
      degraded: false,
      timedOut: false,
      released: true,
      startedAt: null,
      error: null,
    });
    this.#port = null;
    this.#handleHeld = false;
    this.#closeRun = null;
    this.#closeError = null;
    this.#driverWriteState = { inFlight: 0 };
  }

  /**
   * Finish release bookkeeping for a driver-confirmed close event that arrives
   * after an earlier close attempt failed or timed out. The closed port must
   * notify close listeners exactly once and clear the same-path quarantine;
   * until this event (or a successful close) the handle stays occupied.
   */
  #completeLateClose(state) {
    if (state !== null) {
      clearUnconfirmedClose(state);
      this.#clearClosePendingWatchdog(state);
      if (state.disconnectNotified) return;
      state.disconnectNotified = true;
      state.releaseConfirmed = true;
      state.nativeCloseSeen = true;
      state.driverClosePending = false;
      state.driverCloseSettled = true;
      state.driverCloseSucceeded = true;
      state.driverCloseError = null;
    }
    this.#notifyCloseListeners();
  }

  /**
   * Wait for a driver close that the stream already started on a read failure.
   * We must not issue a second port.close() while the native handle is still
   * held; the driver-confirmed close event (or its rejected promise) settles
   * this wait, bounded by closeTimeoutMs.
   */
  async #waitForInFlightDriverClose(port, nativeFd, state) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let closeFailed = false;
      let lateReleaseHandled = false;
      let timer = null;
      let removeCloseListener = () => {};

      const onHandleReleased = () => {
        if (this.#port !== port) return;
        this.#port = null;
        this.#handleHeld = false;
        this.#closeRun = null;
        this.#closeError = null;
        this.#driverWriteState = { inFlight: 0 };
      };

      const finish = (error) => {
        if (!error) {
          removeCloseListener();
          // A confirmed release always settles this wait and cancels its
          // timer, even if a re-entrant close has already cleared or replaced
          // the port. Only the attempt that still owns the port updates the
          // current connection's close metadata.
          if (this.#port === port) {
            this.#detachPortListeners(port, state);
            onHandleReleased();
            this.#setCloseState({
              status: 'released',
              pending: false,
              degraded: false,
              timedOut: false,
              released: true,
              startedAt: null,
              error: null,
            });
            // A driver-confirmed close that completes after an earlier
            // active-close timeout or rejection still earns its single close
            // notification and clears the same-path quarantine.
            if ((timedOut || closeFailed) && !lateReleaseHandled) {
              lateReleaseHandled = true;
              this.#completeLateClose(state);
            }
          }
        } else if (!settled) {
          closeFailed = true;
          if (this.#port === port) {
            this.#setCloseState({
              status: 'failed',
              pending: false,
              degraded: false,
              timedOut: false,
              released: false,
              startedAt: null,
              error: describeCloseError(error),
            });
          }
        }
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (error) reject(error);
        else resolve();
      };

      const onClose = () => finish();
      if (typeof port.once === 'function') {
        port.once('close', onClose);
        removeCloseListener = () => {
          if (typeof port.off === 'function') port.off('close', onClose);
          else if (typeof port.removeListener === 'function') port.removeListener('close', onClose);
        };
      } else if (typeof port.on === 'function') {
        port.on('close', onClose);
        removeCloseListener = () => {
          if (typeof port.off === 'function') port.off('close', onClose);
          else if (typeof port.removeListener === 'function') port.removeListener('close', onClose);
        };
      } else {
        finish();
        return;
      }

      if (state !== null && state.driverCloseOutcome !== null) {
        state.driverCloseOutcome.then((outcome) => {
          if (outcome.ok === false) finish(outcome.error);
        });
      }

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        this.#abortPendingIo(port, nativeFd);
        finish(closeTimeoutError());
      }, this.closeTimeoutMs);
    });
  }

  /**
   * Close a port with a bounded fallback.
   *
   * serialport's callback is the normal completion signal, but a USB CDC driver
   * that still holds received bytes (notably ESP32 native USB) can leave it and
   * the close event pending forever. Waiting for either signal plus a timeout
   * keeps plugin teardown from hanging.
   */
  async #closePort(port, nativeFd, state) {
    await this.#discardReceive(port, nativeFd);
    if (state !== null) {
      // A native close event may have released the handle while the receive
      // purge was still pending. Finish the release instead of consulting the
      // now-stale prior close failure below.
      if (isReleaseConfirmed(state)) {
        this.#confirmReleasedHandle(port, state);
        return;
      }
      // A read failure during the flush window can start the stream's own
      // close. Reuse that in-flight close instead of issuing a second
      // port.close() that would only report "Port is not open" while the
      // driver still holds the handle.
      if (state.driverCloseSucceeded && state.nativeCloseSeen) return;
      if (state.driverCloseStarted && !state.nativeCloseSeen
        && (state.driverClosePending || state.driverCloseSucceeded)) {
        return this.#waitForInFlightDriverClose(port, nativeFd, state);
      }
      if (state.driverCloseSettled && !state.driverCloseSucceeded && port.isOpen !== true) {
        throw state.driverCloseError ?? closePendingError();
      }
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let closeFailed = false;
      let lateReleaseHandled = false;
      let timer = null;
      let removeCloseListener = () => {};

      // Only a completed close proves the OS gave the handle back. A late
      // callback after a timeout counts too: the driver did eventually let go,
      // so the port must stop looking occupied.
      const onHandleReleased = () => {
        if (this.#port !== port) return;
        this.#port = null;
        // Keep #connection until #detachPortListeners restores the stream
        // wrappers and marks the state detached.
        this.#handleHeld = false;
        this.#closeRun = null;
        this.#closeError = null;
        this.#driverWriteState = { inFlight: 0 };
      };

      const finish = (error) => {
        if (!error) {
          removeCloseListener();
          // A confirmed release always settles this wait and cancels its
          // timer, even if a re-entrant close has already cleared or replaced
          // the port. Only the attempt that still owns the port updates the
          // current connection's close metadata.
          if (this.#port === port) {
            this.#detachPortListeners(port, state);
            onHandleReleased();
            this.#setCloseState({
              status: 'released',
              pending: false,
              degraded: false,
              timedOut: false,
              released: true,
              startedAt: null,
              error: null,
            });
            // A native close event that arrives after a timeout or rejected
            // close still counts as the driver-confirmed release: notify close
            // listeners once and clear the same-path quarantine.
            if ((timedOut || closeFailed) && !lateReleaseHandled) {
              lateReleaseHandled = true;
              this.#completeLateClose(state);
            }
          }
        } else if (!settled) {
          closeFailed = true;
          if (this.#port === port) {
            this.#setCloseState({
              status: 'failed',
              pending: false,
              degraded: false,
              timedOut: false,
              released: false,
              startedAt: null,
              error: describeCloseError(error),
            });
          }
        }
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (error) reject(error);
        else resolve();
      };

      const onClose = () => finish();
      if (typeof port.once === 'function') {
        port.once('close', onClose);
        removeCloseListener = () => {
          if (typeof port.off === 'function') port.off('close', onClose);
          else if (typeof port.removeListener === 'function') port.removeListener('close', onClose);
        };
      } else if (typeof port.on === 'function') {
        port.on('close', onClose);
        removeCloseListener = () => {
          if (typeof port.off === 'function') port.off('close', onClose);
          else if (typeof port.removeListener === 'function') port.removeListener('close', onClose);
        };
      }

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        // Destroying the port only tears down the JavaScript object: the COM
        // handle stayed open (reopening the same port returned "Access denied"),
        // so resolving here claimed a release that never happened. Give the
        // driver one last chance to drop its pending reads, then report the
        // timeout as what it is.
        this.#abortPendingIo(port, nativeFd);
        finish(closeTimeoutError());
      }, this.closeTimeoutMs);

      try {
        const result = typeof port.close === 'function'
          ? port.close((error) => finish(error))
          : undefined;
        if (result !== null && result !== undefined && typeof result.then === 'function') {
          result.then(() => finish(), (error) => finish(error));
        }
      } catch (error) {
        finish(error);
      }
    });
  }

  /**
   * Throw away the bytes the driver has received but not handed over yet.
   *
   * Disconnecting means "let go now", not "keep showing what already arrived":
   * the tail is deliberately lost, and losing it is what lets CloseHandle stop
   * waiting for the driver to drain its queue. serialport's `flush()` is the
   * only discard primitive the binding exposes (PurgeComm with
   * PURGE_RXCLEAR|PURGE_TXABORT|PURGE_TXCLEAR on Windows, see
   * @serialport/bindings-cpp/src/serialport_win.cpp). `drain()` waits for the
   * transmit side instead, which is the opposite of what is needed here.
   */
  async #discardReceive(port, nativeFd) {
    // One budget for the whole discard phase (still shorter than the close
    // timeout). Two separate windows would let a wedged driver stretch the worst
    // case to purge x2 + close, which is why the bound is shared.
    const deadline = Date.now() + Math.min(this.closeTimeoutMs, PURGE_TIMEOUT_MS);
    if (typeof port.flush === 'function') {
      const flushed = await raceTimeout(
        invokeCallbackMethod(port, 'flush', []).then(() => true, () => false),
        Math.max(0, deadline - Date.now()),
        false,
      );
      if (flushed) return true;
    }
    // No binding-level discard, or it failed: fall back to PurgeComm directly.
    // The close still has to run when neither works, it just reverts to waiting
    // for the driver.
    return raceTimeout(this.#invokeNativePurge(port, nativeFd, false), Math.max(0, deadline - Date.now()), false);
  }

  #invokeNativePurge(port, nativeFd, abort) {
    try {
      const result = this.nativePurge({ port, fd: nativeFd, abort });
      if (result !== null && result !== undefined && typeof result.then === 'function') {
        return result.then((value) => value === true, () => false);
      }
      return Promise.resolve(result === true);
    } catch {
      return Promise.resolve(false);
    }
  }

  /**
   * Last attempt on a timed-out close: drop buffered RX again and cancel the
   * pending reads. CloseHandle is already in flight there, and calling it twice
   * on the same handle is undefined behaviour, so this stops at
   * CancelIoEx/PurgeComm(PURGE_RXABORT).
   */
  #abortPendingIo(port, nativeFd) {
    try {
      const result = this.nativePurge({ port, fd: nativeFd, abort: true });
      if (result !== null && result !== undefined && typeof result.then === 'function') {
        result.catch(() => {});
      }
    } catch {
      // A driver that ignores this keeps the handle; the close reports that.
    }
  }

  #nativeFdOf(port) {
    const fd = port?.port?.fd;
    return typeof fd === 'number' && fd > 0 ? fd : null;
  }

  onData(listener) {
    if (typeof listener !== 'function') throw new TypeError('onData requires a function');
    this.#dataListeners.add(listener);
    return () => this.#dataListeners.delete(listener);
  }

  onError(listener) {
    if (typeof listener !== 'function') throw new TypeError('onError requires a function');
    this.#errorListeners.add(listener);
    return () => this.#errorListeners.delete(listener);
  }

  onClose(listener) {
    if (typeof listener !== 'function') throw new TypeError('onClose requires a function');
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  async setSignals({ dtr, rts } = {}) {
    if (this.#port === null) throw new Error('Serial port is not open');
    await invokeCallbackMethod(this.#port, 'set', [{ dtr, rts }]);
  }

  /**
   * Apply new line settings to the open port.
   *
   * serialport ^13's `port.update()` delegates to the native binding, and that
   * binding only applies `baudRate` (GetCommState/SetCommState on Windows,
   * tcsetattr speed on POSIX). It silently ignores dataBits/parity/stopBits/
   * rtscts. Claiming success for those would leave the session reporting
   * settings the hardware never received, so a framing change on an open port
   * is rejected here with a structured error (`port/update-unsupported`).
   * `SerialSession.configure` handles that case one level up: it commits the
   * validated fields and performs a controlled close + reopen through the
   * reconnect machinery, so the new framing really reaches the next open.
   * Only `baudRate` is changed in place by this transport method.
   */
  async update({ baudRate, dataBits, parity, stopBits, flow } = {}) {
    const port = this.#port;
    if (port === null || port.isOpen !== true) {
      throw Object.assign(new Error('Serial port is not open'), { code: 'port/not-open' });
    }
    const nextBaud = Number.isInteger(baudRate) && baudRate > 0 ? baudRate : this.baudRate;
    const nextDataBits = Number.isInteger(dataBits) ? dataBits : this.dataBits;
    const nextParity = typeof parity === 'string' ? parity : this.parity;
    const nextStopBits = Number.isInteger(stopBits) ? stopBits : this.stopBits;
    const nextFlow = typeof flow === 'string' ? flow : this.flow;
    // 传输层未显式记录的字段按 serialport 的默认值比较：null 不是“随便改都行”，
    // 否则会话字段会改成 7 位而端口仍按默认 8 位收发。
    const currentDataBits = this.dataBits ?? DEFAULT_DATA_BITS;
    const currentParity = this.parity ?? DEFAULT_PARITY;
    const currentStopBits = this.stopBits ?? DEFAULT_STOP_BITS;
    const currentFlow = this.flow ?? DEFAULT_FLOW;
    const unsupported = [];
    if (nextDataBits !== currentDataBits) unsupported.push('dataBits');
    if (nextParity !== currentParity) unsupported.push('parity');
    if (nextStopBits !== currentStopBits) unsupported.push('stopBits');
    if (nextFlow !== currentFlow) unsupported.push('flow');
    if (unsupported.length > 0) {
      const error = new Error(
        `当前串口驱动不支持在端口打开时修改 ${unsupported.join('/')}；请通过会话关闭后按新参数重新打开`,
      );
      error.name = 'SerialUpdateUnsupportedError';
      error.code = 'port/update-unsupported';
      error.details = { cause: 'FramingUpdateUnsupported', fields: unsupported };
      throw error;
    }
    if (nextBaud !== this.baudRate) {
      try {
        await invokeCallbackMethod(port, 'update', [{ baudRate: nextBaud }]);
      } catch (error) {
        const normalized = toTransportError(error, 'port/update-failed');
        if (!normalized.code.startsWith('port/')) normalized.code = 'port/update-failed';
        throw normalized;
      }
    }
    this.baudRate = nextBaud;
    return {
      baudRate: this.baudRate,
      dataBits: this.dataBits,
      parity: this.parity,
      stopBits: this.stopBits,
      flow: this.flow,
    };
  }

  checkWriteBackpressure() {
    const port = this.#port;
    if (port === null || port.isOpen !== true) return;
    const driverWriteState = this.#driverWriteState;
    const streamBacked = isBackpressurableStream(port);
    if (streamBacked && (port.writableNeedDrain === true || port.writableLength >= port.writableHighWaterMark)) {
      throw driverBackpressureError(
        `Serial driver write buffer is backpressured (${port.writableLength}/${port.writableHighWaterMark} bytes queued)`,
        {
          cause: 'DriverBackpressure',
          limitKind: 'stream-high-watermark',
          writableLength: port.writableLength,
          writableHighWaterMark: port.writableHighWaterMark,
          inFlightDriverWrites: driverWriteState.inFlight,
          pendingConfirmations: this.#pendingWriteFailures.size,
        },
      );
    }
    if (driverWriteState.inFlight >= this.maxInFlightWrites) {
      throw driverBackpressureError(
        `Serial driver in-flight writes exceeded limit (${this.maxInFlightWrites})`,
        {
          cause: 'DriverBackpressure',
          limitKind: 'driver-in-flight',
          inFlightDriverWrites: driverWriteState.inFlight,
          maxInFlightWrites: this.maxInFlightWrites,
          pendingConfirmations: this.#pendingWriteFailures.size,
        },
      );
    }
  }

  /**
   * Write a Buffer through serialport's callback API. Rejects when the port is
   * not open or the write callback reports an error.
   *
   * @param {string | Buffer | Uint8Array} data
   * @returns {Promise<{bytesWritten: number}>}
   */
  async write(data) {
    const port = this.#port;
    const state = this.#connection;
    if (port === null || state === null || state.port !== port || port.isOpen !== true) {
      throw Object.assign(new Error('Serial port is not open'), { code: 'port/not-open' });
    }

    this.checkWriteBackpressure();
    const driverWriteState = this.#driverWriteState;

    const buffer = toChunk(data);
    let completion = Promise.withResolvers();
    const completionPromise = completion.promise;
    let writeDone = false;
    let errorNotified = false;
    let driverSettled = false;
    // Only batches already registered when this write was submitted can be
    // retired by its success; a newer write may fail before this older
    // callback settles and its failure evidence must survive.
    const writeFailureBoundary = state.writeFailureSequence;
    // One independent write is its own failure batch unless a shared stream
    // batch already groups it with queued writes from the same driver failure.
    const writeFailureBatch = {};
    const releaseInFlight = () => {
      if (driverSettled) return false;
      driverSettled = true;
      if (driverWriteState.inFlight > 0) driverWriteState.inFlight -= 1;
      return true;
    };
    const notifyWriteError = (target, error, failureBatch = null) => {
      if (errorNotified || target === null) return;
      errorNotified = true;
      const owner = target.owner.deref();
      if (owner === null) return;
      if (!claimWriteErrorNotification(target, failureBatch)) return;
      const normalized = toTransportError(error, 'session/write-failed');
      // 写回调的失败一律归到 write 这一族：底层驱动可能给 EPIPE/EIO 之类的杂码，
      // 会话层只认 `session/write-failed` 才不会把一次 TX 误判成掉线（见
      // SerialSession.#handleError）。真掉线仍由 close/error 事件单独报。
      normalized.code = 'session/write-failed';
      for (const listener of owner.#errorListeners) listener(normalized);
    };
    const finishWrite = (outcome) => {
      if (writeDone) return;
      writeDone = true;
      const currentCompletion = completion;
      completion = null;
      const owner = state.owner.deref();
      if (owner !== null) owner.#pendingWriteFailures.delete(failPending);
      if (currentCompletion !== null) currentCompletion.resolve(outcome);
    };
    const failPending = (code, message, details) => {
      if (writeDone) return;
      const error = Object.assign(new Error(message), { code });
      if (details !== undefined) error.details = details;
      finishWrite({ ok: false, error });
    };
    const onWriteCallback = (error, failureBatch = null) => {
      const effectiveBatch = failureBatch ?? writeFailureBatch;
      const firstDriverSettlement = releaseInFlight();
      if (error === null || error === undefined) {
        if (firstDriverSettlement && isActiveWriteState(state)) {
          retireWriteFailures(state, writeFailureBoundary);
        }
        if (writeDone) return;
        finishWrite({ ok: true, confirmed: true });
        return;
      }
      // A write whose confirmation was already settled by overflow eviction or
      // internal-close finalization still records its first real driver failure
      // as bounded evidence; later duplicate settlements and explicitly closed
      // or replaced connections are ignored. Shared stream batches are already
      // recorded by noteStreamWriteFailure unless they were assigned at internal
      // close, in which case this first detached callback records them.
      if (firstDriverSettlement && isWriteFailureEvidenceState(state)) {
        const evidenceBatch = failureBatch ?? writeFailureBatch;
        if (evidenceBatch.recorded !== true) noteWriteFailure(state, error, evidenceBatch);
      }
      if (writeDone) return;
      const normalized = toTransportError(error, 'session/write-failed');
      normalized.code = 'session/write-failed';
      finishWrite({ ok: false, error: normalized });
      notifyWriteError(state, error, effectiveBatch);
    };
    const activeOwner = state.owner.deref();
    if (activeOwner !== null) activeOwner.#pendingWriteFailures.add(failPending);
    driverWriteState.inFlight += 1;
    try {
      // Acknowledge once the OS accepts the bytes. Waiting for serialport's
      // flush callback hangs forever on ESP32 USB Serial/JTAG. The callback's
      // eventual success or failure travels separately via the completion
      // symbol so takeover observation never mistakes submit for completion.
      const result = port.write(buffer, onWriteCallback);
      if (result !== null && result !== undefined && typeof result.then === 'function') {
        result.then(
          () => {
            const firstDriverSettlement = releaseInFlight();
            if (firstDriverSettlement && isActiveWriteState(state)) {
              retireWriteFailures(state, writeFailureBoundary);
            }
            if (writeDone) return;
            finishWrite({ ok: true, confirmed: true });
          },
          (error) => {
            const firstDriverSettlement = releaseInFlight();
            if (firstDriverSettlement && isWriteFailureEvidenceState(state)) {
              noteWriteFailure(state, error, writeFailureBatch);
            }
            if (writeDone) return;
            const normalized = toTransportError(error, 'session/write-failed');
            normalized.code = 'session/write-failed';
            finishWrite({ ok: false, error: normalized });
            notifyWriteError(state, error, writeFailureBatch);
          },
        );
      }
    } catch (error) {
      const firstDriverSettlement = releaseInFlight();
      if (firstDriverSettlement && !writeDone && isActiveWriteState(state)) {
        noteWriteFailure(state, error, writeFailureBatch);
      }
      const normalized = toTransportError(error, 'session/write-failed');
      failPending(normalized.code, normalized.message);
      throw normalized;
    }
    this.#evictOverflowPendingWrites();

    const result = { bytesWritten: buffer.length };
    Object.defineProperty(result, SERIAL_WRITE_COMPLETION, {
      value: completionPromise,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return result;
  }

  #evictOverflowPendingWrites() {
    while (this.#pendingWriteFailures.size > this.maxPendingWrites) {
      const oldest = this.#pendingWriteFailures.values().next().value;
      if (oldest === undefined) break;
      oldest(
        'session/write-unconfirmed',
        `Serial write confirmation tracking exceeded limit (${this.maxPendingWrites}); oldest pending write marked unconfirmed`,
        { cause: 'PendingWriteOverflow' },
      );
      this.#pendingWriteFailures.delete(oldest);
    }
  }

  #failPendingWrites() {
    for (const fail of [...this.#pendingWriteFailures]) {
      fail('session/write-unconfirmed', 'Serial port closed before the write callback confirmed the transfer');
    }
  }

  [HANDLE_READ_FAILURE_DISCONNECT](state) {
    if (state.detached || state.closing || state.disconnectNotified) return;
    if (this.#connection !== state || this.#port !== state.port) return;
    state.disconnectNotified = true;
    if (this.#closeRun === null && (state.driverCloseSucceeded || state.nativeCloseSeen)) {
      this.#releaseInternallyClosedPort(state.port, state);
    }
    this.#notifyCloseListeners();
  }

  #releaseInternallyClosedPort(port, state) {
    if (this.#port !== port) return;
    this.#clearClosePendingWatchdog(state);
    this.#setCloseState({
      status: 'released',
      pending: false,
      degraded: false,
      timedOut: false,
      released: true,
      startedAt: null,
      error: null,
    });
    // Let binding.write rejections already queued for this tick settle their
    // own completions as session/write-failed first; everything still pending
    // afterwards belongs to a hung driver write and converges to unconfirmed.
    queueMicrotask(() => {
      this.#failPendingWrites();
    });
    clearUnconfirmedClose(state);
    const connection = this.#connection !== null && this.#connection.port === port
      ? this.#connection
      : (state !== null && state.port === port ? state : null);
    if (connection !== null) {
      connection.detached = true;
      connection.internallyClosed = true;
      // Records that will be settled by the same Writable error must share one
      // failure batch even after this queue is dropped, so detached callbacks
      // claim a single notification while still settling every completion.
      let detachedFailureBatch = null;
      for (const record of connection.streamWriteRecords) {
        if (record.error !== null && record.error !== undefined) continue;
        if (detachedFailureBatch === null) detachedFailureBatch = {};
        record.detachedFailureBatch = detachedFailureBatch;
      }
      const restore = connection.restoreBinding;
      connection.restoreBinding = null;
      if (typeof restore === 'function') restore();
      connection.streamWriteRecords.length = 0;
      if (this.#connection === connection) this.#connection = null;
    }
    if (state !== null) state.internallyClosed = true;
    this.#port = null;
    this.#handleHeld = false;
    this.#closeRun = null;
    this.#closeError = null;
    this.#driverWriteState = { inFlight: 0 };
    const listenerOwner = connection !== null && connection.port === port
      ? connection
      : (state !== null && state.port === port ? state : null);
    if (listenerOwner !== null) {
      if (typeof port.off === 'function') {
        for (const [event, listener] of listenerOwner.portListeners) {
          if (event !== 'error') port.off(event, listener);
        }
      } else if (typeof port.removeListener === 'function') {
        for (const [event, listener] of listenerOwner.portListeners) {
          if (event !== 'error') port.removeListener(event, listener);
        }
      }
      // Drop transport- and state-held listener/port references so the closed
      // resources become collectable; the port-side error listener stays behind to
      // forward a late independent driver error until a new connection replaces it.
      listenerOwner.portListeners = [];
    }
    if (connection !== null) connection.port = null;
    if (state !== null) state.port = null;
    if (typeof port === 'object' || typeof port === 'function') detachedPorts.add(port);
  }

  #markPortRetired(port) {
    if (typeof port === 'object' || typeof port === 'function') detachedPorts.add(port);
  }

  #detachPortListeners(port, state = null) {
    if (port === null) return;
    const current = this.#connection !== null && this.#connection.port === port
      ? this.#connection
      : null;
    // A stale outer close can finish after a newer connection B replaced
    // #connection. Use the passed state to still retire A's own listeners and
    // binding wrappers without touching B.
    const connection = current ?? (state !== null && state.port === port ? state : null);
    if (connection !== null) {
      this.#clearClosePendingWatchdog(connection);
      connection.detached = true;
      const restore = connection.restoreBinding;
      connection.restoreBinding = null;
      if (typeof restore === 'function') restore();
      connection.streamWriteRecords.length = 0;
      if (this.#connection === connection) this.#connection = null;
    }
    const listeners = connection !== null ? connection.portListeners : [];
    if (connection !== null) connection.portListeners = [];
    if (listeners.length === 0) return;
    const canRemove = typeof port.off === 'function' || typeof port.removeListener === 'function';
    if (typeof port.off === 'function') {
      for (const [event, listener] of listeners) port.off(event, listener);
    } else if (typeof port.removeListener === 'function') {
      for (const [event, listener] of listeners) port.removeListener(event, listener);
    }
    if (typeof port === 'object' || typeof port === 'function') detachedPorts.add(port);
    if (canRemove && typeof port.on === 'function' && !detachedErrorPorts.has(port)) {
      detachedErrorPorts.add(port);
      port.on('error', ignoreDetachedPortError);
    }
  }
}

