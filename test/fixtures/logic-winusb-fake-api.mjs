/**
 * Offline fake WinUSB native API for worker-thread transport tests.
 * Never loads koffi, WinUSB, COM or any real device.
 */

export const FAKE_COUNTER_SLOTS = Object.freeze({
  createFileCalls: 0,
  closeHandleCalls: 1,
  initCalls: 2,
  freeCalls: 3,
  policyInCalls: 4,
  policyOutCalls: 5,
  policyInType: 6,
  policyOutType: 7,
  policyInTimeout: 8,
  policyOutTimeout: 9,
  readCalls: 10,
  writeCalls: 11,
  lastWriteLen: 12,
  lastReadLen: 13,
  lastCreateFlags: 14,
  getLastErrorCalls: 15,
  blockedReadStarted: 16,
  blockedWriteStarted: 17,
  lastReadPipe: 18,
  lastWritePipe: 19,
  lastReadOverlappedNull: 20,
  lastWriteOverlappedNull: 21,
  policyValueLength: 22,
  totalPolicyCalls: 23,
  createPathMatch: 24,
  writeBytesMatch: 25,
});

export const FAKE_WRITE_BYTES_BASE = 32;
export const FAKE_READ_BYTES_BASE = 64;
export const FAKE_COUNTER_LENGTH = 96;

export const FAKE_CONTROL_SLOTS = Object.freeze({
  blockRead: 0,
  blockWrite: 1,
});

function readBytes(buffer, length) {
  const bytes = [];
  for (let index = 0; index < length; index += 1) bytes.push(buffer[index]);
  return bytes;
}

function recordBytes(view, base, bytes) {
  const length = Math.min(bytes.length, 32);
  for (let index = 0; index < length; index += 1) view[base + index] = bytes[index];
}

/**
 * @param {object} config serialized fake behavior
 * @param {Int32Array} counters shared counters
 * @param {Int32Array | null} control shared control flags
 */
export function createFakeWinUsbApi(config = {}, counters = new Int32Array(FAKE_COUNTER_LENGTH), control = null) {
  let errno = 0;
  let policyCallCount = 0;
  const pendingReads = Array.isArray(config.readResults) ? config.readResults.slice() : [];
  const pendingWrites = Array.isArray(config.writeResults) ? config.writeResults.slice() : [];
  let lastWriteBuffer = null;

  const setLastError = (value) => {
    errno = Number.isInteger(value) ? value : 0;
  };

  return {
    CreateFileW(path, access, share, security, disposition, flags, template) {
      counters[FAKE_COUNTER_SLOTS.createFileCalls] += 1;
      counters[FAKE_COUNTER_SLOTS.lastCreateFlags] = flags;
      counters[FAKE_COUNTER_SLOTS.createPathMatch] = config.pathExpected === undefined || config.pathExpected === null
        ? 1
        : (path === config.pathExpected ? 1 : 0);
      if (config.createFileOk === false) {
        setLastError(config.createFileErrno ?? 2);
        return 0;
      }
      return { handle: 1, access, share, security, disposition, template };
    },
    CloseHandle(handle) {
      if (handle !== null && handle !== undefined) counters[FAKE_COUNTER_SLOTS.closeHandleCalls] += 1;
      return true;
    },
    GetLastError() {
      counters[FAKE_COUNTER_SLOTS.getLastErrorCalls] += 1;
      return errno;
    },
    WinUsb_Initialize(handle, out) {
      counters[FAKE_COUNTER_SLOTS.initCalls] += 1;
      if (config.initOk === false) {
        setLastError(config.initErrno ?? 87);
        return false;
      }
      if (handle === null || handle === undefined) return false;
      out[0] = { winusb: 2 };
      return true;
    },
    WinUsb_Free(handle) {
      if (handle !== null && handle !== undefined) counters[FAKE_COUNTER_SLOTS.freeCalls] += 1;
      return true;
    },
    WinUsb_SetPipePolicy(handle, pipe, type, length, policy) {
      policyCallCount += 1;
      counters[FAKE_COUNTER_SLOTS.totalPolicyCalls] = policyCallCount;
      counters[FAKE_COUNTER_SLOTS.policyValueLength] = length;
      const timeout = policy.readUInt32LE(0);
      if (pipe === 0x86) {
        counters[FAKE_COUNTER_SLOTS.policyInCalls] += 1;
        counters[FAKE_COUNTER_SLOTS.policyInType] = type;
        counters[FAKE_COUNTER_SLOTS.policyInTimeout] = timeout;
      } else if (pipe === 0x06) {
        counters[FAKE_COUNTER_SLOTS.policyOutCalls] += 1;
        counters[FAKE_COUNTER_SLOTS.policyOutType] = type;
        counters[FAKE_COUNTER_SLOTS.policyOutTimeout] = timeout;
      }
      const failPipe = Array.isArray(config.policyFailPipes) && config.policyFailPipes.includes(pipe);
      const failCall = Number.isInteger(config.policyFailOnCall) && config.policyFailOnCall === policyCallCount;
      if (failPipe || failCall) {
        setLastError(config.policyErrno ?? 31);
        return false;
      }
      if (handle === null || handle === undefined) return false;
      return true;
    },
    WinUsb_ReadPipe(handle, pipe, buffer, length, transferred, overlapped) {
      counters[FAKE_COUNTER_SLOTS.readCalls] += 1;
      counters[FAKE_COUNTER_SLOTS.lastReadLen] = length;
      counters[FAKE_COUNTER_SLOTS.lastReadPipe] = pipe;
      counters[FAKE_COUNTER_SLOTS.lastReadOverlappedNull] = overlapped === null ? 1 : 0;
      if (control !== null && control[FAKE_CONTROL_SLOTS.blockRead] === 1) {
        counters[FAKE_COUNTER_SLOTS.blockedReadStarted] += 1;
        Atomics.wait(control, FAKE_CONTROL_SLOTS.blockRead, 1, 60000);
      }
      const entry = pendingReads.length > 0
        ? pendingReads.shift()
        : { ok: false, errno: 121, transferred: 0 };
      if (entry?.throwMessage) throw new Error(entry.throwMessage);
      if (entry?.ok === true) {
        const bytes = Array.from(entry.bytes ?? []);
        for (let index = 0; index < bytes.length && index < buffer.length; index += 1) buffer[index] = bytes[index];
        transferred[0] = entry.transferred ?? bytes.length;
        if (transferred[0] >= 0 && transferred[0] <= length) {
          recordBytes(counters, FAKE_READ_BYTES_BASE, bytes.slice(0, Math.min(bytes.length, 32)));
        }
        return true;
      }
      transferred[0] = entry?.transferred ?? 0;
      setLastError(entry?.errno ?? 5);
      return entry?.ok ?? false;
    },
    WinUsb_WritePipe(handle, pipe, buffer, length, transferred, overlapped) {
      counters[FAKE_COUNTER_SLOTS.writeCalls] += 1;
      counters[FAKE_COUNTER_SLOTS.lastWriteLen] = length;
      counters[FAKE_COUNTER_SLOTS.lastWritePipe] = pipe;
      counters[FAKE_COUNTER_SLOTS.lastWriteOverlappedNull] = overlapped === null ? 1 : 0;
      lastWriteBuffer = readBytes(buffer, length);
      recordBytes(counters, FAKE_WRITE_BYTES_BASE, lastWriteBuffer);
      counters[FAKE_COUNTER_SLOTS.writeBytesMatch] = Array.isArray(config.expectedWriteBytes)
        ? (lastWriteBuffer.length === config.expectedWriteBytes.length
          && lastWriteBuffer.every((value, index) => value === config.expectedWriteBytes[index]) ? 1 : 0)
        : 1;
      if (control !== null && control[FAKE_CONTROL_SLOTS.blockWrite] === 1) {
        counters[FAKE_COUNTER_SLOTS.blockedWriteStarted] += 1;
        Atomics.wait(control, FAKE_CONTROL_SLOTS.blockWrite, 1, 60000);
      }
      const entry = pendingWrites.length > 0
        ? pendingWrites.shift()
        : { ok: true };
      if (entry?.throwMessage) throw new Error(entry.throwMessage);
      if (entry?.ok === true) {
        transferred[0] = entry.transferred ?? length;
        if (entry.ok) return true;
      }
      transferred[0] = entry?.transferred ?? 0;
      setLastError(entry?.errno ?? 5);
      return entry?.ok ?? false;
    },
  };
}
