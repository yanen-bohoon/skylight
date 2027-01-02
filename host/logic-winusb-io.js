/**
 * Worker-side WinUSB pipe I/O for the optional logic analyzer transport.
 *
 * This module is imported only by the WinUSB worker thread (or by offline
 * tests using a fake native API). It never runs on the host event loop:
 * WinUsb_ReadPipe / WinUsb_WritePipe are synchronous FFI calls and would
 * otherwise block timers, HTTP and STOP/close handling.
 *
 * Fail-closed rules:
 * - PIPE_TRANSFER_TIMEOUT is configured for BOTH directions (IN 0x86 and OUT
 *   0x06) before any pipe transfer; zero/infinite values are never used;
 * - WinUsb_SetPipePolicy is checked with GetLastError and a failure aborts
 *   before any pipe call;
 * - return codes are checked strictly, timeout codes 121/995/1460 are
 *   classified per contract, transferred counts are validated and never
 *   clamped, and partial/overflowing writes are errors.
 *
 * Cancellation/reclaim model: pipe calls run on koffi's async broker thread
 * when the binding exposes `.async`, freeing this worker event loop to handle
 * a `reclaim`/`close` control message while native I/O is pending. The worker
 * thread then calls WinUsb_AbortPipe (CancelIoEx fallback) on the same process
 * handle, waits for the native call to return, and only then runs
 * WinUsb_Free/CloseHandle and acknowledges. Cross-thread cancellation relies
 * on WinUSB's documented abort semantics; bindings without async/cancel support
 * cannot interrupt a stuck call and are reported to the host as unconfirmed
 * reclaim rather than a fake release.
 */

// WinUsb_Initialize requires an overlapped handle even for synchronous pipe calls.
const FILE_FLAG_OVERLAPPED = 0x40000000;
const FILE_ATTRIBUTE_NORMAL = 0x80;
export const WINUSB_OPEN_FLAGS = FILE_FLAG_OVERLAPPED | FILE_ATTRIBUTE_NORMAL;

export const IF5_PIPE_OUT = 0x06;
export const IF5_PIPE_IN = 0x86;
export const PIPE_TRANSFER_TIMEOUT = 0x03;
export const PIPE_POLICY_VALUE_BYTES = 4;

export const ERROR_SEM_TIMEOUT = 121;
export const ERROR_OPERATION_ABORTED = 995;
export const ERROR_DEVICE_NOT_CONNECTED = 1167;
export const ERROR_TIMEOUT = 1460;

export const WINUSB_TIMEOUT_ERROR_CODES = Object.freeze([
  ERROR_SEM_TIMEOUT,
  ERROR_OPERATION_ABORTED,
  ERROR_TIMEOUT,
]);

export const DEFAULT_READ_BUFFER_BYTES = 4096;
export const DEFAULT_READ_TIMEOUT_MS = 150;
export const DEFAULT_WRITE_TIMEOUT_MS = 1000;
/** Largest finite ULONG timeout; 0 and 0xffffffff mean "wait forever" to WinUSB. */
export const MAX_PIPE_TIMEOUT_MS = 0xfffffffe;
const MAX_READ_BUFFER_BYTES = 65536;

export function isWinUsbTimeoutCode(code) {
  return WINUSB_TIMEOUT_ERROR_CODES.includes(code);
}

export function normalizePipeTimeoutMs(value, fallback = DEFAULT_READ_TIMEOUT_MS) {
  const fallbackValue = Number.isFinite(Number(fallback)) ? Math.trunc(Number(fallback)) : DEFAULT_READ_TIMEOUT_MS;
  const safeFallback = Math.max(1, Math.min(MAX_PIPE_TIMEOUT_MS, fallbackValue));
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return safeFallback;
  return Math.max(1, Math.min(MAX_PIPE_TIMEOUT_MS, Math.trunc(numeric)));
}

function ioError(message, code, details = {}) {
  const error = new Error(message);
  error.code = code;
  for (const [key, value] of Object.entries(details)) {
    if (value !== undefined) error[key] = value;
  }
  return error;
}

export function serializeWinUsbError(error) {
  if (error === null || typeof error !== 'object') {
    return { name: 'Error', message: String(error ?? 'unknown error') };
  }
  const payload = {
    name: typeof error.name === 'string' ? error.name : 'Error',
    message: typeof error.message === 'string' ? error.message : String(error),
  };
  for (const key of ['code', 'reason', 'op', 'win32Error', 'timeout', 'pipe', 'transferred', 'requested', 'detail', 'failedReleases', 'winUsbFree', 'closeHandle']) {
    if (error[key] !== undefined) payload[key] = error[key];
  }
  return payload;
}

export function deserializeWinUsbError(payload) {
  const source = payload !== null && typeof payload === 'object' ? payload : {};
  const error = new Error(typeof source.message === 'string' ? source.message : 'WinUSB worker error');
  if (typeof source.name === 'string' && source.name !== '') error.name = source.name;
  for (const key of ['code', 'reason', 'op', 'win32Error', 'timeout', 'pipe', 'transferred', 'requested', 'detail', 'failedReleases', 'winUsbFree', 'closeHandle']) {
    if (source[key] !== undefined) error[key] = source[key];
  }
  return error;
}

// Koffi returns INVALID_HANDLE_VALUE as an unsigned pointer-sized bigint.
const INVALID_HANDLE_VALUE = process.arch === 'ia32' || process.arch === 'arm' ? 0xffffffffn : 0xffffffffffffffffn;

export function isInvalidWin32Handle(handle) {
  return !handle || handle === -1 || handle === -1n || handle === INVALID_HANDLE_VALUE;
}

function lastErrorCode(api) {
  if (typeof api?.GetLastError !== 'function') return null;
  try {
    const value = api.GetLastError();
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Invoke a native pipe call. When the binding exposes koffi-style `.async`
 * (real koffi functions do), the call runs on Koffi's async broker thread and
 * the worker thread stays free to process cancellation while the native call
 * is pending. Synchronous-only fakes fall back to an in-thread call.
 *
 * GetLastError() on Windows is thread-local and koffi restores it once the
 * async callback returns, so failure codes are captured inside the callback.
 */
function invokePipe(api, name, args) {
  const fn = api[name];
  if (typeof fn === 'function' && typeof fn.async === 'function') {
    return new Promise((resolve, reject) => {
      let settled = false;
      try {
        fn.async(...args, (error, result) => {
          if (settled) return;
          settled = true;
          if (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          const ok = result === true;
          resolve({ ok, lastError: ok ? null : lastErrorCode(api) });
        });
      } catch (error) {
        if (!settled) {
          settled = true;
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }
  try {
    const ok = fn(...args) === true;
    return Promise.resolve({ ok, lastError: ok ? null : lastErrorCode(api) });
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

export function resolveReadBufferBytes(maxPacketSize, readBufferBytes) {
  const requested = Number.isFinite(Number(readBufferBytes)) ? Math.trunc(Number(readBufferBytes)) : MAX_READ_BUFFER_BYTES;
  const cap = Math.max(1, Math.min(requested, MAX_READ_BUFFER_BYTES));
  const packet = Number.isFinite(Number(maxPacketSize)) ? Math.trunc(Number(maxPacketSize)) : 512;
  return Math.max(1, Math.min(MAX_READ_BUFFER_BYTES, Math.max(packet, cap)));
}

function createReadBuffer(maxPacketSize, readBufferBytes) {
  return Buffer.alloc(resolveReadBufferBytes(maxPacketSize, readBufferBytes));
}

function validateApi(api) {
  if (api === null || typeof api !== 'object') {
    throw new TypeError('WinUSB I/O session requires a native API object');
  }
  for (const name of [
    'CreateFileW',
    'CloseHandle',
    'GetLastError',
    'WinUsb_Initialize',
    'WinUsb_Free',
    'WinUsb_SetPipePolicy',
    'WinUsb_ReadPipe',
    'WinUsb_WritePipe',
  ]) {
    if (typeof api[name] !== 'function') {
      throw new TypeError(`WinUSB I/O session is missing native API ${name}`);
    }
  }
}

function closeQuietly(api, deviceHandle, interfaceHandle) {
  try { if (interfaceHandle) api.WinUsb_Free(interfaceHandle); } catch { /* best effort */ }
  try { if (deviceHandle) api.CloseHandle(deviceHandle); } catch { /* best effort */ }
}

function hasNativeHandle(handle) {
  return handle !== null && handle !== undefined && handle !== 0 && handle !== false;
}

function isNativeReleaseSuccess(value) {
  // koffi declares WinUsb_Free/CloseHandle as 'bool' (JS boolean); Win32 BOOL
  // is an int with TRUE=1. Anything else (FALSE/0/undefined/objects/strings)
  // must not be treated as a confirmed release.
  return value === true || value === 1;
}

function releaseOne(api, method, handle) {
  if (!hasNativeHandle(handle)) {
    return { status: 'not-required', ok: true, attempted: false, threw: false, detail: null };
  }
  if (typeof api?.[method] !== 'function') {
    return { status: 'failed', ok: false, attempted: false, threw: false, detail: 'missing native method' };
  }
  try {
    const value = api[method](handle);
    const ok = isNativeReleaseSuccess(value);
    return { status: ok ? 'released' : 'failed', ok, attempted: true, threw: false, detail: null };
  } catch (error) {
    return {
      status: 'threw',
      ok: false,
      attempted: true,
      threw: true,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Release both native handles and report whether each call actually
 * succeeded. WinUsb_Free and CloseHandle are always attempted independently so
 * a failure in one never skips the other; only an explicit success return
 * counts as released.
 */
export function releaseWinUsbHandles(api, deviceHandle, interfaceHandle) {
  const winUsbFree = releaseOne(api, 'WinUsb_Free', interfaceHandle);
  const closeHandle = releaseOne(api, 'CloseHandle', deviceHandle);
  const failedReleases = [];
  if (!winUsbFree.ok) failedReleases.push('WinUsb_Free');
  if (!closeHandle.ok) failedReleases.push('CloseHandle');
  const ok = failedReleases.length === 0;
  return { ok, reclaimed: ok, winUsbFree, closeHandle, failedReleases };
}

function releaseResponseFields(release) {
  return {
    reclaimed: release.ok === true,
    winUsbFree: release.winUsbFree.status,
    closeHandle: release.closeHandle.status,
    failedReleases: [...release.failedReleases],
    ...(release.winUsbFree.detail === null ? {} : { winUsbFreeDetail: release.winUsbFree.detail }),
    ...(release.closeHandle.detail === null ? {} : { closeHandleDetail: release.closeHandle.detail }),
  };
}

function releaseFailureError(release) {
  const statuses = {
    ...(release.winUsbFree.ok ? {} : { winUsbFree: release.winUsbFree.status }),
    ...(release.closeHandle.ok ? {} : { closeHandle: release.closeHandle.status }),
  };
  return ioError(
    `WinUSB handle release failed (${release.failedReleases.join(', ')})`,
    'LOGIC_HANDLE_RELEASE_FAILED',
    {
      reason: 'handle-release-failed',
      failedReleases: [...release.failedReleases],
      ...statuses,
    },
  );
}

export function createWinUsbIoSession({
  api,
  path,
  maxPacketSize = 512,
  readBufferBytes = DEFAULT_READ_BUFFER_BYTES,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
  writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS,
} = {}) {
  validateApi(api);
  if (typeof path !== 'string' || path === '') {
    throw new TypeError('WinUSB I/O session requires an interface path');
  }
  const initialReadTimeoutMs = normalizePipeTimeoutMs(readTimeoutMs, DEFAULT_READ_TIMEOUT_MS);
  const initialWriteTimeoutMs = normalizePipeTimeoutMs(writeTimeoutMs, DEFAULT_WRITE_TIMEOUT_MS);
  let deviceHandle = null;
  let interfaceHandle = null;
  let readBuffer = null;
  let currentInTimeoutMs = null;
  let currentOutTimeoutMs = null;
  let open = false;
  let closed = false;
  let lastRelease = null;
  let pendingTransfer = null;

  const cancelledError = (op, detail = null) => ioError(
    `WinUsb_${op === 'read' ? 'ReadPipe' : 'WritePipe'} cancelled for resource reclamation`,
    'LOGIC_DISCONNECTED',
    {
      reason: 'io-cancelled',
      op,
      ...(detail === null ? {} : { detail }),
    },
  );

  const setPipeTimeout = (pipeId, timeoutMs, label) => {
    const normalized = normalizePipeTimeoutMs(timeoutMs, pipeId === IF5_PIPE_IN ? initialReadTimeoutMs : initialWriteTimeoutMs);
    const policy = Buffer.alloc(PIPE_POLICY_VALUE_BYTES);
    policy.writeUInt32LE(normalized, 0);
    let ok;
    try {
      ok = api.WinUsb_SetPipePolicy(interfaceHandle, pipeId, PIPE_TRANSFER_TIMEOUT, PIPE_POLICY_VALUE_BYTES, policy);
    } catch (error) {
      throw ioError(`WinUsb_SetPipePolicy threw for ${label} pipe 0x${pipeId.toString(16)}`, 'LOGIC_PIPE_POLICY_FAILED', {
        pipe: pipeId,
        reason: 'set-pipe-policy-threw',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    if (ok !== true) {
      const errorCode = lastErrorCode(api);
      throw ioError(`WinUsb_SetPipePolicy failed for ${label} pipe 0x${pipeId.toString(16)} (${errorCode ?? 'unknown'})`, 'LOGIC_PIPE_POLICY_FAILED', {
        pipe: pipeId,
        reason: 'set-pipe-policy-failed',
        ...(errorCode === null ? {} : { win32Error: errorCode }),
      });
    }
    return normalized;
  };

  return {
    open() {
      if (closed) throw ioError('logic WinUSB transport is closed', 'LOGIC_NOT_OPEN');
      if (open) return;
      try {
        const handle = api.CreateFileW(
          path,
          0x80000000 | 0x40000000,
          0x00000001 | 0x00000002,
          null,
          3,
          WINUSB_OPEN_FLAGS,
          null,
        );
        if (isInvalidWin32Handle(handle)) {
          const errorCode = lastErrorCode(api);
          throw ioError(`CreateFileW failed for logic interface (${errorCode ?? 'unknown'})`, 'LOGIC_OPEN_FAILED', {
            reason: 'create-file-failed',
            ...(errorCode === null ? {} : { win32Error: errorCode }),
          });
        }
        deviceHandle = handle;
        const out = [null];
        let initialized;
        try {
          initialized = api.WinUsb_Initialize(handle, out);
        } catch (error) {
          throw ioError(`WinUsb_Initialize threw (${error instanceof Error ? error.message : String(error)})`, 'LOGIC_WINUSB_INIT_FAILED', {
            reason: 'winusb-init-threw',
          });
        }
        if (initialized !== true || !out[0]) {
          const errorCode = lastErrorCode(api);
          throw ioError(`WinUsb_Initialize failed (${errorCode ?? 'unknown'})`, 'LOGIC_WINUSB_INIT_FAILED', {
            reason: 'winusb-init-failed',
            ...(errorCode === null ? {} : { win32Error: errorCode }),
          });
        }
        interfaceHandle = out[0];
        // Both directions are bounded BEFORE any pipe call; a policy failure is
        // fatal and must not fall back to WinUSB's infinite default timeout.
        currentInTimeoutMs = setPipeTimeout(IF5_PIPE_IN, initialReadTimeoutMs, 'IN');
        currentOutTimeoutMs = setPipeTimeout(IF5_PIPE_OUT, initialWriteTimeoutMs, 'OUT');
        readBuffer = createReadBuffer(maxPacketSize, readBufferBytes);
        open = true;
      } catch (error) {
        const release = releaseWinUsbHandles(api, deviceHandle, interfaceHandle);
        if (error !== null && typeof error === 'object') error.nativeHandleRelease = release;
        deviceHandle = null;
        interfaceHandle = null;
        readBuffer = null;
        currentInTimeoutMs = null;
        currentOutTimeoutMs = null;
        throw error;
      }
    },

    async read({ timeoutMs = initialReadTimeoutMs } = {}) {
      if (!open || closed) throw ioError('logic transport is not open', 'LOGIC_NOT_OPEN');
      const timeout = normalizePipeTimeoutMs(timeoutMs, initialReadTimeoutMs);
      if (timeout !== currentInTimeoutMs) {
        const applied = setPipeTimeout(IF5_PIPE_IN, timeout, 'IN');
        currentInTimeoutMs = applied;
      }
      const transferred = [0];
      const pending = { pipe: IF5_PIPE_IN, cancelled: false };
      pendingTransfer = pending;
      let outcome;
      try {
        outcome = await invokePipe(api, 'WinUsb_ReadPipe', [interfaceHandle, IF5_PIPE_IN, readBuffer, readBuffer.length, transferred, null]);
      } catch (error) {
        if (pending.cancelled) throw cancelledError('read', error instanceof Error ? error.message : String(error));
        throw ioError(`WinUsb_ReadPipe threw (${error instanceof Error ? error.message : String(error)})`, 'LOGIC_READ_FAILED', {
          reason: 'read-threw',
          op: 'read',
        });
      } finally {
        if (pendingTransfer === pending) pendingTransfer = null;
      }
      if (pending.cancelled) throw cancelledError('read');
      if (outcome.ok !== true) {
        const errorCode = outcome.lastError;
        if (isWinUsbTimeoutCode(errorCode)) {
          return { data: new Uint8Array(0), timeout: true, win32Error: errorCode };
        }
        if (errorCode === ERROR_DEVICE_NOT_CONNECTED) {
          throw ioError(`WinUsb_ReadPipe disconnected (${errorCode})`, 'LOGIC_DISCONNECTED', {
            reason: 'device-not-connected',
            op: 'read',
            win32Error: errorCode,
          });
        }
        throw ioError(`WinUsb_ReadPipe failed (${errorCode ?? 'unknown'})`, 'LOGIC_READ_FAILED', {
          reason: 'read-failed',
          op: 'read',
          ...(errorCode === null ? {} : { win32Error: errorCode }),
        });
      }
      const count = transferred[0];
      if (!Number.isSafeInteger(count) || count < 0 || count > readBuffer.length) {
        throw ioError(`WinUsb_ReadPipe reported invalid transferred length ${String(count)} for ${readBuffer.length}-byte request`, 'LOGIC_READ_FAILED', {
          reason: count > readBuffer.length ? 'transferred-overflow' : 'transferred-invalid',
          op: 'read',
          transferred: count,
          requested: readBuffer.length,
        });
      }
      return {
        data: new Uint8Array(readBuffer.subarray(0, count)),
        timeout: false,
      };
    },

    async write(frame) {
      if (!open || closed) throw ioError('logic transport is not open', 'LOGIC_NOT_OPEN');
      const bytes = frame instanceof Uint8Array ? frame : Uint8Array.from(frame ?? []);
      if (bytes.length === 0) return 0;
      if (currentOutTimeoutMs === null) {
        const applied = setPipeTimeout(IF5_PIPE_OUT, initialWriteTimeoutMs, 'OUT');
        currentOutTimeoutMs = applied;
      }
      const transferred = [0];
      const pending = { pipe: IF5_PIPE_OUT, cancelled: false };
      pendingTransfer = pending;
      let outcome;
      try {
        outcome = await invokePipe(api, 'WinUsb_WritePipe', [interfaceHandle, IF5_PIPE_OUT, Buffer.from(bytes), bytes.length, transferred, null]);
      } catch (error) {
        if (pending.cancelled) throw cancelledError('write', error instanceof Error ? error.message : String(error));
        throw ioError(`WinUsb_WritePipe threw (${error instanceof Error ? error.message : String(error)})`, 'LOGIC_WRITE_FAILED', {
          reason: 'write-threw',
          op: 'write',
        });
      } finally {
        if (pendingTransfer === pending) pendingTransfer = null;
      }
      if (pending.cancelled) throw cancelledError('write');
      if (outcome.ok !== true) {
        const errorCode = outcome.lastError;
        if (isWinUsbTimeoutCode(errorCode)) {
          throw ioError(`WinUsb_WritePipe timed out (${errorCode})`, 'LOGIC_WRITE_TIMEOUT', {
            reason: 'write-timeout',
            op: 'write',
            timeout: true,
            win32Error: errorCode,
          });
        }
        if (errorCode === ERROR_DEVICE_NOT_CONNECTED) {
          throw ioError(`WinUsb_WritePipe disconnected (${errorCode})`, 'LOGIC_DISCONNECTED', {
            reason: 'device-not-connected',
            op: 'write',
            win32Error: errorCode,
          });
        }
        throw ioError(`WinUsb_WritePipe failed (${errorCode ?? 'unknown'})`, 'LOGIC_WRITE_FAILED', {
          reason: 'write-failed',
          op: 'write',
          ...(errorCode === null ? {} : { win32Error: errorCode }),
        });
      }
      const count = transferred[0];
      if (!Number.isSafeInteger(count) || count < 0 || count > bytes.length) {
        throw ioError(`WinUsb_WritePipe reported invalid transferred length ${String(count)} for ${bytes.length}-byte request`, 'LOGIC_WRITE_FAILED', {
          reason: count > bytes.length ? 'transferred-overflow' : 'transferred-invalid',
          op: 'write',
          transferred: count,
          requested: bytes.length,
        });
      }
      if (count !== bytes.length) {
        throw ioError(`WinUsb_WritePipe partial write ${count}/${bytes.length}`, 'LOGIC_WRITE_FAILED', {
          reason: 'partial-write',
          op: 'write',
          transferred: count,
          requested: bytes.length,
        });
      }
      return count;
    },

    /**
     * Cancel the in-flight pipe transfer from the worker control path so a
     * stuck synchronous WinUSB wait returns and handles can be freed. On real
     * Windows this calls WinUsb_AbortPipe on the same interface handle from the
     * worker thread while the koffi async call runs on its broker thread, with
     * CancelIoEx as the fallback; both are documented cross-thread cancel APIs.
     */
    cancelPending() {
      const pending = pendingTransfer;
      if (closed || !open || pending === null) {
        return { aborted: false, pending: pending !== null, method: null };
      }
      pending.cancelled = true;
      let aborted = false;
      let method = null;
      if (typeof api.WinUsb_AbortPipe === 'function') {
        try {
          if (api.WinUsb_AbortPipe(interfaceHandle, pending.pipe) === true) {
            aborted = true;
            method = 'WinUsb_AbortPipe';
          }
        } catch { /* fall through to CancelIoEx */ }
      }
      if (!aborted && typeof api.CancelIoEx === 'function') {
        try {
          if (api.CancelIoEx(deviceHandle, null) === true) {
            aborted = true;
            method = 'CancelIoEx';
          }
        } catch { /* best effort */ }
      }
      return { aborted, pending: true, method };
    },

    close() {
      if (closed) return lastRelease ?? releaseWinUsbHandles(api, null, null);
      closed = true;
      open = false;
      const release = releaseWinUsbHandles(api, deviceHandle, interfaceHandle);
      lastRelease = release;
      deviceHandle = null;
      interfaceHandle = null;
      readBuffer = null;
      return release;
    },

    get isOpen() { return open; },
  };
}

/**
 * Service worker-thread messages for one WinUSB I/O session.
 *
 * Pipe calls run asynchronously when the native binding supports it, so the
 * worker event loop can process `cancel`/`reclaim`/`close` control messages
 * while a native transfer is pending. Reclaim cancels the pending transfer,
 * waits for the native call to return, and only then runs WinUsb_Free /
 * CloseHandle before acknowledging, so the host knows whether handles were
 * actually released. A synchronous-only binding cannot be interrupted in the
 * middle of a call; that path is reported to the host as unconfirmed reclaim.
 */
export function runWinUsbIoWorker(port, api, options = {}) {
  const session = createWinUsbIoSession({ ...options, api });
  const asyncNative = typeof api?.WinUsb_ReadPipe?.async === 'function'
    && typeof api?.WinUsb_WritePipe?.async === 'function';
  const nativeCancel = typeof api?.WinUsb_AbortPipe === 'function'
    || typeof api?.CancelIoEx === 'function';
  const capabilities = Object.freeze({
    reclaim: true,
    asyncNative,
    nativeCancel,
    reclaimStuck: asyncNative && nativeCancel,
  });
  let activeOp = null;
  let portClosed = false;
  const respond = (payload) => {
    try { port.postMessage(payload); } catch { /* main thread already gone */ }
  };
  const closePort = () => {
    if (portClosed) return;
    portClosed = true;
    setImmediate(() => { try { port.close(); } catch { /* already closed */ } });
  };
  const reclaim = (message) => {
    const id = message.id;
    const pending = activeOp;
    let cancelResult = { aborted: false, pending: false, method: null };
    try { cancelResult = session.cancelPending(); } catch { /* best effort */ }
    Promise.resolve(pending).catch(() => {}).then(() => {
      let release = null;
      let error = null;
      try {
        release = session.close();
      } catch (caught) {
        error = caught;
      }
      if (error !== null) {
        respond({ id, ok: false, reclaimed: false, closed: false, error: serializeWinUsbError(error) });
        closePort();
        return;
      }
      const fields = releaseResponseFields(release);
      const confirmed = release.ok === true;
      respond({
        id,
        ok: confirmed,
        reclaimed: confirmed,
        closed: true,
        aborted: cancelResult.aborted === true,
        method: cancelResult.method ?? null,
        winUsbFree: fields.winUsbFree,
        closeHandle: fields.closeHandle,
        failedReleases: fields.failedReleases,
        ...(fields.winUsbFreeDetail === undefined ? {} : { winUsbFreeDetail: fields.winUsbFreeDetail }),
        ...(fields.closeHandleDetail === undefined ? {} : { closeHandleDetail: fields.closeHandleDetail }),
        ...(confirmed ? {} : { error: serializeWinUsbError(releaseFailureError(release)) }),
      });
      closePort();
    });
  };
  port.on('message', (message) => {
    if (message === null || typeof message !== 'object') return;
    const id = message.id;
    try {
      if (message.op === 'open') {
        try {
          session.open();
          respond({ id, ok: true, capabilities });
        } catch (error) {
          const release = error !== null && typeof error === 'object' ? error.nativeHandleRelease ?? null : null;
          if (release === null) {
            respond({
              id,
              ok: false,
              error: serializeWinUsbError(error),
              reclaimed: false,
              winUsbFree: 'not-attempted',
              closeHandle: 'not-attempted',
              failedReleases: [],
            });
          } else {
            const fields = releaseResponseFields(release);
            respond({
              id,
              ok: false,
              error: serializeWinUsbError(error),
              reclaimed: fields.reclaimed,
              winUsbFree: fields.winUsbFree,
              closeHandle: fields.closeHandle,
              failedReleases: fields.failedReleases,
              ...(fields.winUsbFreeDetail === undefined ? {} : { winUsbFreeDetail: fields.winUsbFreeDetail }),
              ...(fields.closeHandleDetail === undefined ? {} : { closeHandleDetail: fields.closeHandleDetail }),
            });
          }
        }
        return;
      }
      if (message.op === 'cancel') {
        const result = session.cancelPending();
        respond({ id, ok: true, aborted: result.aborted === true, method: result.method ?? null, pending: result.pending === true });
        return;
      }
      if (message.op === 'reclaim' || message.op === 'close') {
        reclaim(message);
        return;
      }
      if (message.op === 'read') {
        const op = (async () => {
          try {
            const result = await session.read({ timeoutMs: message.timeoutMs });
            respond({ id, ok: true, data: result.data, timeout: result.timeout === true, win32Error: result.win32Error });
          } catch (error) {
            respond({ id, ok: false, error: serializeWinUsbError(error) });
          }
        })();
        activeOp = op;
        op.finally(() => { if (activeOp === op) activeOp = null; });
        return;
      }
      if (message.op === 'write') {
        const op = (async () => {
          try {
            const transferred = await session.write(message.data);
            respond({ id, ok: true, transferred });
          } catch (error) {
            respond({ id, ok: false, error: serializeWinUsbError(error) });
          }
        })();
        activeOp = op;
        op.finally(() => { if (activeOp === op) activeOp = null; });
        return;
      }
      respond({ id, ok: false, error: serializeWinUsbError(ioError(`unknown worker op ${String(message.op)}`, 'LOGIC_WORKER_PROTOCOL')) });
    } catch (error) {
      respond({ id, ok: false, error: serializeWinUsbError(error) });
    }
  });
}
