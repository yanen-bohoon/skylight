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
 */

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

export const DEFAULT_READ_TIMEOUT_MS = 25;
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
  for (const key of ['code', 'reason', 'win32Error', 'timeout', 'pipe', 'transferred', 'requested', 'detail']) {
    if (error[key] !== undefined) payload[key] = error[key];
  }
  return payload;
}

export function deserializeWinUsbError(payload) {
  const source = payload !== null && typeof payload === 'object' ? payload : {};
  const error = new Error(typeof source.message === 'string' ? source.message : 'WinUSB worker error');
  if (typeof source.name === 'string' && source.name !== '') error.name = source.name;
  for (const key of ['code', 'reason', 'win32Error', 'timeout', 'pipe', 'transferred', 'requested', 'detail']) {
    if (source[key] !== undefined) error[key] = source[key];
  }
  return error;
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

export function createWinUsbIoSession({
  api,
  path,
  maxPacketSize = 512,
  readBufferBytes = 16384,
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
      const handle = api.CreateFileW(
        path,
        0x80000000 | 0x40000000,
        0x00000001 | 0x00000002,
        null,
        3,
        0x80,
        null,
      );
      if (!handle) {
        const errorCode = lastErrorCode(api);
        throw ioError(`CreateFileW failed for logic interface (${errorCode ?? 'unknown'})`, 'LOGIC_OPEN_FAILED', {
          reason: 'create-file-failed',
          ...(errorCode === null ? {} : { win32Error: errorCode }),
        });
      }
      deviceHandle = handle;
      try {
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
        closeQuietly(api, deviceHandle, interfaceHandle);
        deviceHandle = null;
        interfaceHandle = null;
        readBuffer = null;
        currentInTimeoutMs = null;
        currentOutTimeoutMs = null;
        throw error;
      }
    },

    read({ timeoutMs = initialReadTimeoutMs } = {}) {
      if (!open || closed) throw ioError('logic transport is not open', 'LOGIC_NOT_OPEN');
      const timeout = normalizePipeTimeoutMs(timeoutMs, initialReadTimeoutMs);
      if (timeout !== currentInTimeoutMs) {
        const applied = setPipeTimeout(IF5_PIPE_IN, timeout, 'IN');
        currentInTimeoutMs = applied;
      }
      const transferred = [0];
      let ok;
      try {
        ok = api.WinUsb_ReadPipe(interfaceHandle, IF5_PIPE_IN, readBuffer, readBuffer.length, transferred, null);
      } catch (error) {
        throw ioError(`WinUsb_ReadPipe threw (${error instanceof Error ? error.message : String(error)})`, 'LOGIC_READ_FAILED', {
          reason: 'read-threw',
        });
      }
      if (ok !== true) {
        const errorCode = lastErrorCode(api);
        if (isWinUsbTimeoutCode(errorCode)) {
          return { data: new Uint8Array(0), timeout: true, win32Error: errorCode };
        }
        if (errorCode === ERROR_DEVICE_NOT_CONNECTED) {
          throw ioError(`WinUsb_ReadPipe disconnected (${errorCode})`, 'LOGIC_DISCONNECTED', {
            reason: 'device-not-connected',
            win32Error: errorCode,
          });
        }
        throw ioError(`WinUsb_ReadPipe failed (${errorCode ?? 'unknown'})`, 'LOGIC_READ_FAILED', {
          reason: 'read-failed',
          ...(errorCode === null ? {} : { win32Error: errorCode }),
        });
      }
      const count = transferred[0];
      if (!Number.isSafeInteger(count) || count < 0 || count > readBuffer.length) {
        throw ioError(`WinUsb_ReadPipe reported invalid transferred length ${String(count)} for ${readBuffer.length}-byte request`, 'LOGIC_READ_FAILED', {
          reason: count > readBuffer.length ? 'transferred-overflow' : 'transferred-invalid',
          transferred: count,
          requested: readBuffer.length,
        });
      }
      return {
        data: new Uint8Array(readBuffer.subarray(0, count)),
        timeout: false,
      };
    },

    write(frame) {
      if (!open || closed) throw ioError('logic transport is not open', 'LOGIC_NOT_OPEN');
      const bytes = frame instanceof Uint8Array ? frame : Uint8Array.from(frame ?? []);
      if (bytes.length === 0) return 0;
      if (currentOutTimeoutMs === null) {
        const applied = setPipeTimeout(IF5_PIPE_OUT, initialWriteTimeoutMs, 'OUT');
        currentOutTimeoutMs = applied;
      }
      const transferred = [0];
      let ok;
      try {
        ok = api.WinUsb_WritePipe(interfaceHandle, IF5_PIPE_OUT, Buffer.from(bytes), bytes.length, transferred, null);
      } catch (error) {
        throw ioError(`WinUsb_WritePipe threw (${error instanceof Error ? error.message : String(error)})`, 'LOGIC_WRITE_FAILED', {
          reason: 'write-threw',
        });
      }
      if (ok !== true) {
        const errorCode = lastErrorCode(api);
        if (isWinUsbTimeoutCode(errorCode)) {
          throw ioError(`WinUsb_WritePipe timed out (${errorCode})`, 'LOGIC_WRITE_TIMEOUT', {
            reason: 'write-timeout',
            timeout: true,
            win32Error: errorCode,
          });
        }
        if (errorCode === ERROR_DEVICE_NOT_CONNECTED) {
          throw ioError(`WinUsb_WritePipe disconnected (${errorCode})`, 'LOGIC_DISCONNECTED', {
            reason: 'device-not-connected',
            win32Error: errorCode,
          });
        }
        throw ioError(`WinUsb_WritePipe failed (${errorCode ?? 'unknown'})`, 'LOGIC_WRITE_FAILED', {
          reason: 'write-failed',
          ...(errorCode === null ? {} : { win32Error: errorCode }),
        });
      }
      const count = transferred[0];
      if (!Number.isSafeInteger(count) || count < 0 || count > bytes.length) {
        throw ioError(`WinUsb_WritePipe reported invalid transferred length ${String(count)} for ${bytes.length}-byte request`, 'LOGIC_WRITE_FAILED', {
          reason: count > bytes.length ? 'transferred-overflow' : 'transferred-invalid',
          transferred: count,
          requested: bytes.length,
        });
      }
      if (count !== bytes.length) {
        throw ioError(`WinUsb_WritePipe partial write ${count}/${bytes.length}`, 'LOGIC_WRITE_FAILED', {
          reason: 'partial-write',
          transferred: count,
          requested: bytes.length,
        });
      }
      return count;
    },

    close() {
      if (closed) return;
      closed = true;
      open = false;
      closeQuietly(api, deviceHandle, interfaceHandle);
      deviceHandle = null;
      interfaceHandle = null;
      readBuffer = null;
    },

    get isOpen() { return open; },
  };
}

/** Service worker-thread messages sequentially for one WinUSB I/O session. */
export function runWinUsbIoWorker(port, api, options = {}) {
  const session = createWinUsbIoSession({ ...options, api });
  const respond = (payload) => {
    try { port.postMessage(payload); } catch { /* main thread already gone */ }
  };
  port.on('message', (message) => {
    if (message === null || typeof message !== 'object') return;
    const id = message.id;
    try {
      if (message.op === 'open') {
        session.open();
        respond({ id, ok: true });
        return;
      }
      if (message.op === 'read') {
        const result = session.read({ timeoutMs: message.timeoutMs });
        respond({ id, ok: true, data: result.data, timeout: result.timeout === true, win32Error: result.win32Error });
        return;
      }
      if (message.op === 'write') {
        const transferred = session.write(message.data);
        respond({ id, ok: true, transferred });
        return;
      }
      if (message.op === 'close') {
        session.close();
        respond({ id, ok: true });
        setImmediate(() => { try { port.close(); } catch { /* already closed */ } });
        return;
      }
      respond({ id, ok: false, error: serializeWinUsbError(ioError(`unknown worker op ${String(message.op)}`, 'LOGIC_WORKER_PROTOCOL')) });
    } catch (error) {
      respond({ id, ok: false, error: serializeWinUsbError(error) });
    }
  });
}
