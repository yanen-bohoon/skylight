/**
 * Production SkylightProbe_U5 WinUSB transport (IF5 control interface).
 *
 * - Native Win32/WinUSB calls run in-process through lazily-loaded koffi FFI;
 *   no external process is spawned per frame, read or write.
 * - Nothing here runs at import time: koffi, WinUSB and device handles are
 *   only touched when enumerateLogicDevices()/transport.open() is called on
 *   Windows. Tests inject fake transports and never call these defaults.
 * - Device match is strict: interface GUID, MI_05, class 0xFF, exactly the
 *   0x06/0x86 Bulk endpoints with MPS 512, VID/PID 1209:0001 and a 24-hex
 *   serial number. Missing/multiple matches stay fail-closed in the adapter.
 * - Caller request settlement (short timeout/abort) and native completion are
 *   tracked separately: the active queue slot stays occupied until the native
 *   result returns, and a late error/disconnect/partial-write after caller
 *   settlement fails the transport closed. Only a late success releases the
 *   slot; a native transfer still pending past PIPE_TRANSFER_TIMEOUT + slack
 *   keeps the existing active-timeout broken semantics.
 * - Native handle ownership stays with the worker. On fault/close the host
 *   asks the worker's control path to cancel the pending transfer and run
 *   WinUsb_Free/CloseHandle before acknowledging; if that path is unavailable
 *   or unresponsive the worker is terminated and resourceStatus() /
 *   fault errors explicitly report `nativeHandlesReclaimPending: true` and
 *   `resourceReclaim: 'requires-process-restart'` instead of claiming release.
 */

import { Worker } from 'node:worker_threads';
import {
  LOGIC_LIMITS,
  SKYLIGHT_DEVICE,
  SKY_STATUS,
} from './logic-contract.js';
import { parseWinUsbInterfacePath } from './winusb-device-path.js';
import {
  DEFAULT_READ_TIMEOUT_MS,
  DEFAULT_WRITE_TIMEOUT_MS,
  IF5_PIPE_IN,
  IF5_PIPE_OUT,
  deserializeWinUsbError,
  isInvalidWin32Handle,
  normalizePipeTimeoutMs,
  resolveReadBufferBytes,
} from './logic-winusb-io.js';

const USB_DEVICE_INTERFACE_GUID = 'a5dcbf10-6530-11d2-901f-00c04fb951ed';
const DIGCF_PRESENT = 0x00000002;
const DIGCF_DEVICEINTERFACE = 0x00000010;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x00000001;
const FILE_SHARE_WRITE = 0x00000002;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const ERROR_INSUFFICIENT_BUFFER = 122;
const USB_STRING_DESCRIPTOR_TYPE = 3;
const BULK_PIPE_TYPE = 2;
const READ_BUFFER_BYTES = 16384;
const DEFAULT_OPEN_TIMEOUT_MS = 3000;
const DEFAULT_REQUEST_SLACK_MS = 250;
const DEFAULT_TERMINATE_GRACE_MS = 150;
const ACTIVE_DEADLINE_TOLERANCE_MS = 5;
const MAX_QUEUED_REQUESTS = 64;

function parseGuid(text) {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(text);
  if (match === null) throw new TypeError(`invalid GUID ${String(text)}`);
  return {
    Data1: Number.parseInt(match[1], 16),
    Data2: Number.parseInt(match[2], 16),
    Data3: Number.parseInt(match[3], 16),
    Data4: Buffer.from(match[4] + match[5], 'hex'),
  };
}

function normalizeApiModule(moduleValue) {
  return moduleValue?.default ?? moduleValue;
}

export async function importKoffi() {
  const imported = await import('koffi');
  const koffi = normalizeApiModule(imported);
  if (koffi === null || typeof koffi?.load !== 'function') {
    throw new Error('koffi native FFI module is not available');
  }
  return koffi;
}

// Module wrappers can share the same Koffi type registry.
const typesByStruct = new WeakMap();

function winUsbTypes(koffi) {
  const cached = typesByStruct.get(koffi.struct);
  if (cached) return cached;
  const GUID = koffi.struct('GUID', {
    Data1: 'uint32',
    Data2: 'uint16',
    Data3: 'uint16',
    Data4: koffi.array('uint8', 8),
  });
  const SP_DEVICE_INTERFACE_DATA = koffi.struct('SP_DEVICE_INTERFACE_DATA', {
    cbSize: 'uint32',
    InterfaceClassGuid: GUID,
    Flags: 'uint32',
    Reserved: 'uintptr',
  });
  const USB_INTERFACE_DESCRIPTOR = koffi.struct('USB_INTERFACE_DESCRIPTOR', {
    bLength: 'uint8',
    bDescriptorType: 'uint8',
    bInterfaceNumber: 'uint8',
    bAlternateSetting: 'uint8',
    bNumEndpoints: 'uint8',
    bInterfaceClass: 'uint8',
    bInterfaceSubClass: 'uint8',
    bInterfaceProtocol: 'uint8',
    iInterface: 'uint8',
  });
  const WINUSB_PIPE_INFORMATION = koffi.struct('WINUSB_PIPE_INFORMATION', {
    PipeType: 'int32',
    PipeId: 'uint8',
    MaximumPacketSize: 'uint16',
    Interval: 'uint8',
  });
  const types = { GUID, SP_DEVICE_INTERFACE_DATA, USB_INTERFACE_DESCRIPTOR, WINUSB_PIPE_INFORMATION };
  typesByStruct.set(koffi.struct, types);
  return types;
}

/** Bind the Win32/SetupAPI/WinUSB functions used by enumeration and I/O. */
export function createWinUsbApi(koffiModule) {
  const koffi = normalizeApiModule(koffiModule);
  if (koffi === null || typeof koffi?.load !== 'function') {
    throw new Error('koffi native FFI module is not available');
  }
  const kernel32 = koffi.load('kernel32.dll');
  const setupapi = koffi.load('setupapi.dll');
  const winusb = koffi.load('winusb.dll');
  const { GUID, SP_DEVICE_INTERFACE_DATA, USB_INTERFACE_DESCRIPTOR, WINUSB_PIPE_INFORMATION } = winUsbTypes(koffi);
  return {
    koffi,
    GUID,
    SP_DEVICE_INTERFACE_DATA,
    USB_INTERFACE_DESCRIPTOR,
    WINUSB_PIPE_INFORMATION,
    CreateFileW: kernel32.func('__stdcall', 'CreateFileW', 'void*', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']),
    CloseHandle: kernel32.func('__stdcall', 'CloseHandle', 'bool', ['void*']),
    GetLastError: kernel32.func('__stdcall', 'GetLastError', 'uint32', []),
    SetupDiGetClassDevsW: setupapi.func('__stdcall', 'SetupDiGetClassDevsW', 'void*', [koffi.pointer(GUID), 'str16', 'void*', 'uint32']),
    SetupDiEnumDeviceInterfaces: setupapi.func('__stdcall', 'SetupDiEnumDeviceInterfaces', 'bool', [
      'void*', 'void*', koffi.pointer(GUID), 'uint32', koffi.inout(koffi.pointer(SP_DEVICE_INTERFACE_DATA)),
    ]),
    SetupDiGetDeviceInterfaceDetailW: setupapi.func('__stdcall', 'SetupDiGetDeviceInterfaceDetailW', 'bool', [
      'void*', koffi.pointer(SP_DEVICE_INTERFACE_DATA), 'void*', 'uint32', koffi.out(koffi.pointer('uint32')), 'void*',
    ]),
    SetupDiDestroyDeviceInfoList: setupapi.func('__stdcall', 'SetupDiDestroyDeviceInfoList', 'bool', ['void*']),
    WinUsb_Initialize: winusb.func('__stdcall', 'WinUsb_Initialize', 'bool', ['void*', koffi.out(koffi.pointer('void*'))]),
    WinUsb_Free: winusb.func('__stdcall', 'WinUsb_Free', 'bool', ['void*']),
    WinUsb_QueryInterfaceSettings: winusb.func('__stdcall', 'WinUsb_QueryInterfaceSettings', 'bool', ['void*', 'uint8', koffi.out(koffi.pointer(USB_INTERFACE_DESCRIPTOR))]),
    WinUsb_QueryPipe: winusb.func('__stdcall', 'WinUsb_QueryPipe', 'bool', ['void*', 'uint8', 'uint8', koffi.out(koffi.pointer(WINUSB_PIPE_INFORMATION))]),
    WinUsb_GetDescriptor: winusb.func('__stdcall', 'WinUsb_GetDescriptor', 'bool', ['void*', 'uint8', 'uint8', 'uint16', 'void*', 'uint32', koffi.out(koffi.pointer('uint32'))]),
    WinUsb_SetPipePolicy: winusb.func('__stdcall', 'WinUsb_SetPipePolicy', 'bool', ['void*', 'uint8', 'uint32', 'uint32', 'void*']),
    WinUsb_WritePipe: winusb.func('__stdcall', 'WinUsb_WritePipe', 'bool', ['void*', 'uint8', 'void*', 'uint32', koffi.out(koffi.pointer('uint32')), 'void*']),
    WinUsb_ReadPipe: winusb.func('__stdcall', 'WinUsb_ReadPipe', 'bool', ['void*', 'uint8', 'void*', 'uint32', koffi.out(koffi.pointer('uint32')), 'void*']),
    WinUsb_AbortPipe: winusb.func('__stdcall', 'WinUsb_AbortPipe', 'bool', ['void*', 'uint8']),
    CancelIoEx: kernel32.func('__stdcall', 'CancelIoEx', 'bool', ['void*', 'void*']),
  };
}

function decodeDetailPath(koffi, buffer, length) {
  const start = 4;
  const end = Math.min(buffer.length, Number.isFinite(length) ? length : buffer.length);
  const raw = buffer.subarray(start, end);
  let stop = raw.length;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    if (raw[index] === 0 && raw[index + 1] === 0) { stop = index; break; }
  }
  return raw.subarray(0, stop).toString('utf16le');
}

function listInterfacePaths(api, guidText) {
  const guid = parseGuid(guidText);
  const infoSet = api.SetupDiGetClassDevsW(guid, null, null, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
  if (isInvalidWin32Handle(infoSet)) return [];
  const paths = [];
  try {
    for (let index = 0; ; index += 1) {
      const interfaceData = { cbSize: api.koffi.sizeof(api.SP_DEVICE_INTERFACE_DATA) };
      if (!api.SetupDiEnumDeviceInterfaces(infoSet, null, guid, index, interfaceData)) {
        const error = api.GetLastError();
        if (error === 259) break; // ERROR_NO_MORE_ITEMS
        break;
      }
      const required = [0];
      const detailSize = process.arch === 'x64' || process.arch === 'arm64' ? 8 : 6;
      let detail = Buffer.alloc(detailSize);
      detail.writeUInt32LE(detailSize, 0);
      let ok = api.SetupDiGetDeviceInterfaceDetailW(
        infoSet, interfaceData, detail, detail.length,
        required, null,
      );
      if (!ok && api.GetLastError() === ERROR_INSUFFICIENT_BUFFER && required[0] >= detailSize) {
        detail = Buffer.alloc(required[0]);
        detail.writeUInt32LE(detailSize, 0);
        ok = api.SetupDiGetDeviceInterfaceDetailW(
          infoSet, interfaceData, detail, detail.length,
          required, null,
        );
      }
      if (ok) {
        const path = decodeDetailPath(api.koffi, detail, detail.length).replace(/\0+$/u, '');
        if (path !== '') paths.push(path);
      }
    }
  } finally {
    try { api.SetupDiDestroyDeviceInfoList(infoSet); } catch { /* best effort */ }
  }
  return paths;
}

function readSerialNumber(api, interfaceHandle) {
  const descriptor = Buffer.alloc(18);
  const got = [0];
  if (!api.WinUsb_GetDescriptor(interfaceHandle, 1, 0, 0, descriptor, descriptor.length, got) || got[0] < 18) {
    return null;
  }
  const vendorId = descriptor.readUInt16LE(8);
  const productId = descriptor.readUInt16LE(10);
  if (vendorId !== 0x1209 || productId !== 0x0001) return null;
  const serialIndex = descriptor[16];
  if (serialIndex === 0) return null;
  const stringBuffer = Buffer.alloc(256);
  const stringGot = [0];
  if (!api.WinUsb_GetDescriptor(interfaceHandle, USB_STRING_DESCRIPTOR_TYPE, serialIndex, 0x0409, stringBuffer, stringBuffer.length, stringGot)
    || stringGot[0] < 4) {
    return null;
  }
  const length = Math.min(stringGot[0], stringBuffer.length);
  const text = stringBuffer.subarray(2, length - (length % 2)).toString('utf16le').replace(/\0+$/u, '').trim().toUpperCase();
  return /^[0-9A-F]{24}$/.test(text) ? text : null;
}

function queryInterfaceAndPipes(api, interfaceHandle) {
  const settings = {};
  if (!api.WinUsb_QueryInterfaceSettings(interfaceHandle, 0, settings)) return null;
  if (settings.bInterfaceNumber !== 5 || settings.bInterfaceClass !== 0xff
    || settings.bInterfaceSubClass !== 0 || settings.bInterfaceProtocol !== 0) {
    return null;
  }
  const endpoints = [];
  for (let pipeIndex = 0; pipeIndex < settings.bNumEndpoints; pipeIndex += 1) {
    const info = {};
    if (!api.WinUsb_QueryPipe(interfaceHandle, 0, pipeIndex, info)) return null;
    endpoints.push({
      address: info.PipeId,
      type: info.PipeType === BULK_PIPE_TYPE ? 'bulk' : `type-${info.PipeType}`,
      maxPacketSize: info.MaximumPacketSize,
    });
  }
  endpoints.sort((left, right) => left.address - right.address);
  if (endpoints.length !== 2
    || endpoints[0].address !== IF5_PIPE_OUT || endpoints[1].address !== IF5_PIPE_IN
    || endpoints.some((entry) => entry.type !== 'bulk' || entry.maxPacketSize !== 512)) {
    return null;
  }
  return endpoints;
}

function closeQuietly(api, deviceHandle, interfaceHandle) {
  try { if (interfaceHandle) api.WinUsb_Free(interfaceHandle); } catch { /* best effort */ }
  try { if (deviceHandle) api.CloseHandle(deviceHandle); } catch { /* best effort */ }
}

/**
 * Enumerate SkylightProbe_U5 IF5 observations for the logic adapter.
 * Returns only validated-shape observations; missing serial/endpoints/class
 * observations are still returned with invalid/missing fields so the adapter
 * fails closed instead of silently picking another device.
 */
export async function enumerateLogicDevices({ koffiModule = null, api = null, platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  const resolved = api ?? createWinUsbApi(koffiModule ?? await importKoffi());
  const if5Paths = listInterfacePaths(resolved, SKYLIGHT_DEVICE.interfaceGuid);
  const siblingPaths = listInterfacePaths(resolved, USB_DEVICE_INTERFACE_GUID);
  const siblingByInstance = new Map();
  for (const path of siblingPaths) {
    const parsed = parseWinUsbInterfacePath(path, {
      interfaceGuids: [USB_DEVICE_INTERFACE_GUID],
      interfaceNumbers: ['00', '02', '04'],
    });
    if (parsed.ok !== true) continue;
    const { interfaceNumber, instanceId } = parsed.value;
    const key = instanceId.toUpperCase();
    const entry = siblingByInstance.get(key) ?? {};
    if (interfaceNumber === '00') entry.if0Path = path;
    if (interfaceNumber === '02' || interfaceNumber === '04') entry.cdcPath = path;
    siblingByInstance.set(key, entry);
  }
  const devices = [];
  for (const path of if5Paths) {
    const parsed = parseWinUsbInterfacePath(path, {
      interfaceGuids: [SKYLIGHT_DEVICE.interfaceGuid],
      interfaceNumbers: ['05'],
    });
    if (parsed.ok !== true) {
      devices.push({ interfacePath: path, serialNumber: null });
      continue;
    }
    const deviceHandle = resolved.CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, null, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, null);
    if (isInvalidWin32Handle(deviceHandle)) {
      devices.push({ interfacePath: path, serialNumber: null });
      continue;
    }
    let interfaceHandle = null;
    try {
      const out = [null];
      if (!resolved.WinUsb_Initialize(deviceHandle, out) || !out[0]) {
        devices.push({ interfacePath: path, serialNumber: null });
        continue;
      }
      interfaceHandle = out[0];
      const endpoints = queryInterfaceAndPipes(resolved, interfaceHandle);
      const serialNumber = readSerialNumber(resolved, interfaceHandle);
      const instanceKey = parsed.value.instanceId.toUpperCase();
      const sibling = siblingByInstance.get(instanceKey) ?? {};
      const parentCandidate = `USB\\VID_1209&PID_0001\\${instanceKey}`;
      devices.push({
        vendorId: '1209',
        productId: '0001',
        interfaceNumber: 5,
        interfaceClass: 0xff,
        interfaceSubClass: 0,
        interfaceProtocol: 0,
        interfaceGuid: SKYLIGHT_DEVICE.interfaceGuid,
        interfacePath: path,
        serialNumber,
        endpoints: endpoints ?? [],
        if0Path: sibling.if0Path ?? null,
        cdcPath: sibling.cdcPath ?? null,
        cdcParent: sibling.cdcPath ?? parentCandidate,
        parentDeviceId: parentCandidate,
        containerId: null,
      });
    } catch {
      devices.push({ interfacePath: path, serialNumber: null });
    } finally {
      closeQuietly(resolved, deviceHandle, interfaceHandle);
    }
  }
  return devices;
}

function normalizePositiveMs(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(1, Math.min(0x7fffffff, Math.trunc(numeric)));
}

/**
 * Default monotonic clock for duration/deadline accounting. Calendar time
 * (Date.now) must not be used to classify timeouts because an external wall
 * clock jump would otherwise expire requests or trigger active-timeout faults
 * before the real native budget elapsed.
 */
function defaultMonotonicNow() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Number(process.hrtime.bigint()) / 1e6;
}

const HANDLE_RELEASE_NAMES = Object.freeze(['WinUsb_Free', 'CloseHandle']);

function releaseFailuresFromMessage(message) {
  if (!Array.isArray(message?.failedReleases)) return [];
  return HANDLE_RELEASE_NAMES.filter((name) => message.failedReleases.includes(name));
}

function isConfirmedReleaseStatus(status) {
  return status === 'released' || status === 'not-required';
}

/**
 * Fail-closed confirmation of native handle release shared by fault reclaim,
 * normal close and open-failure cleanup. Only a response that explicitly
 * claims `reclaimed: true`, carries an empty `failedReleases` array and names
 * each individual handle as `released` or `not-required` may be reported as
 * reclaimed. Missing, unknown, failed or throwing individual statuses keep the
 * handles pending and name the unconfirmed handle(s) in releaseFailures.
 */
function confirmedHandleRelease(message) {
  const record = message !== null && typeof message === 'object' ? message : null;
  const reportedFailures = releaseFailuresFromMessage(record);
  const winUsbFreeConfirmed = isConfirmedReleaseStatus(record?.winUsbFree);
  const closeHandleConfirmed = isConfirmedReleaseStatus(record?.closeHandle);
  const unconfirmed = [];
  if (!winUsbFreeConfirmed) unconfirmed.push('WinUsb_Free');
  if (!closeHandleConfirmed) unconfirmed.push('CloseHandle');
  const releaseFailures = HANDLE_RELEASE_NAMES.filter(
    (name) => reportedFailures.includes(name) || unconfirmed.includes(name),
  );
  const failedReleasesEmpty = Array.isArray(record?.failedReleases) && record.failedReleases.length === 0;
  const confirmed = record !== null
    && record.reclaimed === true
    && failedReleasesEmpty
    && winUsbFreeConfirmed
    && closeHandleConfirmed;
  return { confirmed, releaseFailures };
}

function transportError(message, code, details = {}) {
  const error = new Error(message);
  error.code = code;
  for (const [key, value] of Object.entries(details)) {
    if (value !== undefined) error[key] = value;
  }
  return error;
}

function assertWorkerLike(worker) {
  if (worker === null || typeof worker !== 'object'
    || typeof worker.postMessage !== 'function'
    || typeof worker.on !== 'function') {
    throw new TypeError('WinUSB workerFactory must return a worker-like object with postMessage() and on()');
  }
  return worker;
}

async function settleWithin(promise, budgetMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, Math.max(1, budgetMs));
    Promise.resolve(promise).then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    }, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function terminateWorker(worker, budgetMs) {
  if (worker === null || typeof worker !== 'object') return false;
  let settled = false;
  try {
    if (typeof worker.terminate === 'function') {
      settled = await settleWithin(worker.terminate(), Math.max(1, budgetMs));
    }
  } catch { /* best effort */ }
  // Last-resort unref: a koffi FFI thread stuck in a native call cannot be
  // reclaimed by terminate(), so at minimum it must never pin the Node loop.
  try { worker.unref?.(); } catch { /* best effort */ }
  return settled;
}

/**
 * Create one IF5 WinUSB transport.
 *
 * open() lazily spawns a dedicated worker thread that owns the WinUSB handles
 * and performs every synchronous WinUsb_ReadPipe / WinUsb_WritePipe call.
 * The host event loop only exchanges bounded messages with that worker, so
 * timers, HTTP, STOP and close stay responsive even if a native call stalls.
 * close() rejects pending operations immediately and terminates the worker
 * within its bounded budget.
 */
export function createWinUsbLogicTransport({
  device,
  api = null,
  loadApi = null,
  platform = process.platform,
  maxPacketSize = 512,
  readBufferBytes = READ_BUFFER_BYTES,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
  writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS,
  openTimeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
  closeTimeoutMs = LOGIC_LIMITS.closeTimeoutMs,
  readDeadlineSlackMs = DEFAULT_REQUEST_SLACK_MS,
  writeDeadlineSlackMs = DEFAULT_REQUEST_SLACK_MS,
  workerFactory = null,
  nativeApiModule = null,
  monotonicNow = null,
} = {}) {
  if (device === null || typeof device !== 'object' || typeof device.path !== 'string') {
    throw new TypeError('createWinUsbLogicTransport requires a normalized logic device with path');
  }
  if (api !== null || loadApi !== null) {
    throw new Error('WinUSB pipe I/O must run in a worker thread; inject workerFactory instead of a synchronous api');
  }
  const monotonicClock = typeof monotonicNow === 'function' ? monotonicNow : defaultMonotonicNow;
  const readMonotonicMs = () => Number(monotonicClock());
  const path = device.if5Path ?? device.path;
  const bufferBytes = resolveReadBufferBytes(maxPacketSize, readBufferBytes);
  const readTimeout = normalizePipeTimeoutMs(readTimeoutMs, DEFAULT_READ_TIMEOUT_MS);
  const writeTimeout = normalizePipeTimeoutMs(writeTimeoutMs, DEFAULT_WRITE_TIMEOUT_MS);
  const openTimeout = normalizePositiveMs(openTimeoutMs, DEFAULT_OPEN_TIMEOUT_MS);
  const closeBudget = normalizePositiveMs(closeTimeoutMs, LOGIC_LIMITS.closeTimeoutMs);
  const readSlack = normalizePositiveMs(readDeadlineSlackMs, DEFAULT_REQUEST_SLACK_MS);
  const writeSlack = normalizePositiveMs(writeDeadlineSlackMs, DEFAULT_REQUEST_SLACK_MS);
  const workerConfig = Object.freeze({
    path,
    maxPacketSize,
    readBufferBytes: bufferBytes,
    readTimeoutMs: readTimeout,
    writeTimeoutMs: writeTimeout,
    ...(typeof nativeApiModule === 'string' && nativeApiModule !== '' ? { nativeApiModule } : {}),
  });
  let worker = null;
  let workerCapabilities = null;
  let opened = false;
  let closed = false;
  let closing = false;
  let broken = false;
  let faultError = null;
  let faultTerminate = null;
  let faultTerminateTarget = null;
  let openPromise = null;
  let closePromise = null;
  const controlWaiters = new Map();
  let nextId = 1;
  let activeEntry = null;
  const queue = [];
  const closeHandlers = new Set();
  const errorHandlers = new Set();
  const resourceState = {
    resourceReclaim: 'not-required',
    nativeHandlesReclaimPending: false,
    nativeHandlesReclaimed: false,
    releaseFailures: [],
  };

  const setResourceState = (next) => {
    Object.assign(resourceState, next);
  };

  const applyResourceFields = (error) => {
    if (error === null || typeof error !== 'object') return error;
    error.resourceReclaim = resourceState.resourceReclaim;
    error.nativeHandlesReclaimPending = resourceState.nativeHandlesReclaimPending;
    if (resourceState.nativeHandlesReclaimed === true) error.nativeHandlesReclaimed = true;
    else delete error.nativeHandlesReclaimed;
    if (resourceState.releaseFailures.length > 0) error.releaseFailures = [...resourceState.releaseFailures];
    else delete error.releaseFailures;
    return error;
  };

  const updateFaultResourceFields = () => {
    applyResourceFields(faultError);
  };

  const fail = (error) => {
    for (const handler of errorHandlers) {
      try { handler(error); } catch { /* best effort */ }
    }
  };

  const finishControlWaiters = (result) => {
    for (const finish of Array.from(controlWaiters.values())) finish(result);
  };

  const awaitControlResponse = (target, op, budgetMs) => new Promise((resolve) => {
    const id = nextId++;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      controlWaiters.delete(id);
      resolve(result);
    };
    timer = setTimeout(() => finish({ ok: false, timedOut: true, reclaimed: false }), Math.max(1, budgetMs));
    controlWaiters.set(id, finish);
    try {
      target.postMessage({ id, op });
    } catch {
      finish({ ok: false, postFailed: true, reclaimed: false });
    }
  });

  /**
   * All fault paths share this tracked, bounded termination. The promise is
   * recorded in faultTerminate so close() waits for it within its own budget;
   * terminateWorker always calls unref() as the last resort when terminate()
   * never settles.
   */
  const trackWorkerTermination = (target, budgetMs) => {
    if (target === null || typeof target !== 'object') return Promise.resolve(false);
    const promise = terminateWorker(target, budgetMs);
    faultTerminate = promise;
    faultTerminateTarget = target;
    promise.then(() => {
      if (faultTerminate === promise) {
        faultTerminate = null;
        faultTerminateTarget = null;
      }
    });
    return promise;
  };

  /**
   * Reclaim ownership of native WinUSB handles after a fault. The worker is
   * asked to cancel the pending transfer and run WinUsb_Free/CloseHandle; only
   * an explicit acknowledgement marks the handles reclaimed. If the control
   * path is unavailable or unresponsive the worker is terminated and the
   * resource state stays fail-closed as requiring a process restart.
   */
  const startFaultCleanup = (target, { stuck = false } = {}) => {
    if (target === null || typeof target !== 'object') return Promise.resolve();
    const totalBudget = Math.max(1, Math.min(DEFAULT_TERMINATE_GRACE_MS, closeBudget));
    const reclaimBudget = Math.max(1, Math.floor((totalBudget * 2) / 3));
    setResourceState({ resourceReclaim: 'in-process', nativeHandlesReclaimPending: true, nativeHandlesReclaimed: false, releaseFailures: [] });
    updateFaultResourceFields();
    faultTerminateTarget = target;
    const promise = (async () => {
      const controlSupported = workerCapabilities?.reclaim === true
        && (stuck === false || workerCapabilities?.reclaimStuck === true);
      const startedAt = readMonotonicMs();
      let reclaimed = false;
      let releaseFailures = [];
      if (controlSupported) {
        const response = await awaitControlResponse(target, 'reclaim', reclaimBudget);
        const release = confirmedHandleRelease(response.response);
        releaseFailures = release.releaseFailures;
        reclaimed = response.ok === true && release.confirmed;
      }
      const remaining = controlSupported
        ? Math.max(1, totalBudget - (readMonotonicMs() - startedAt))
        : totalBudget;
      if (reclaimed) {
        setResourceState({
          resourceReclaim: 'reclaimed',
          nativeHandlesReclaimPending: false,
          nativeHandlesReclaimed: true,
          releaseFailures: [],
        });
        updateFaultResourceFields();
      } else {
        setResourceState({
          resourceReclaim: 'requires-process-restart',
          nativeHandlesReclaimPending: true,
          nativeHandlesReclaimed: false,
          releaseFailures,
        });
        updateFaultResourceFields();
      }
      await terminateWorker(target, remaining);
    })().catch(() => {});
    faultTerminate = promise;
    promise.then(() => {
      if (faultTerminate === promise) {
        faultTerminate = null;
        faultTerminateTarget = null;
      }
    });
    return promise;
  };

  const clearEntryTimer = (entry) => {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const clearActiveTimer = (entry) => {
    if (entry.activeTimer !== null) {
      clearTimeout(entry.activeTimer);
      entry.activeTimer = null;
    }
  };

  const finalizeEntry = (entry, outcome, { keepActiveTimer = false } = {}) => {
    if (entry.settled) return;
    entry.settled = true;
    clearEntryTimer(entry);
    if (!keepActiveTimer) clearActiveTimer(entry);
    if (entry.signal !== null && entry.onAbort !== null) {
      try { entry.signal.removeEventListener('abort', entry.onAbort); } catch { /* best effort */ }
      entry.onAbort = null;
    }
    if (outcome.ok === true) entry.resolve(outcome.message);
    else entry.reject(outcome.error);
  };

  const removeQueued = (entry) => {
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
  };

  const rejectAll = (error) => {
    if (activeEntry !== null) {
      const entry = activeEntry;
      activeEntry = null;
      clearActiveTimer(entry);
      finalizeEntry(entry, { ok: false, error });
    }
    while (queue.length > 0) {
      finalizeEntry(queue.shift(), { ok: false, error });
    }
  };

  const activeTimeoutError = (entry) => transportError(
    `WinUSB ${entry.op} active I/O exceeded native timeout policy ${entry.policyTimeoutMs}ms plus ${entry.slackMs}ms slack`,
    'LOGIC_DISCONNECTED',
    {
      reason: `${entry.op}-active-timeout`,
      op: entry.op,
      timeout: true,
      activeTimeout: true,
      transportBroken: true,
      transportFault: true,
      policyTimeoutMs: entry.policyTimeoutMs,
      slackMs: entry.slackMs,
      budgetMs: entry.activeBudgetMs,
    },
  );

  const faultTransport = (error, { target = worker, stuck = false } = {}) => {
    if (broken || closed || closing) return false;
    broken = true;
    opened = false;
    faultError = error;
    worker = null;
    const active = activeEntry;
    activeEntry = null;
    if (active !== null) {
      clearActiveTimer(active);
      finalizeEntry(active, { ok: false, error });
    }
    while (queue.length > 0) {
      finalizeEntry(queue.shift(), { ok: false, error });
    }
    startFaultCleanup(target, { stuck });
    applyResourceFields(error);
    fail(error);
    return true;
  };

  const faultActiveTimeout = (entry) => {
    if (broken || closed || closing) {
      if (!entry.settled) finalizeEntry(entry, { ok: false, error: activeTimeoutError(entry) });
      return;
    }
    // Existing core rule preserved: a native transfer still pending after
    // PIPE_TRANSFER_TIMEOUT + slack is active-timeout broken even though the
    // caller may already have received its shorter requestTimeout.
    faultTransport(activeTimeoutError(entry), { stuck: true });
  };

  /**
   * Validate a native success payload before the slot is released. This runs
   * for both pending and caller-settled (late) entries, so a late short write
   * or overflowing read can never be silently discarded.
   */
  const validateNativeSuccess = (entry, message) => {
    if (message?.ok !== true) return null;
    if (entry.op === 'write') {
      const requested = entry.payload?.data?.length ?? 0;
      const transferred = message.transferred;
      if (!Number.isSafeInteger(transferred) || transferred < 0 || transferred > requested) {
        return transportError(
          `WinUsb_WritePipe reported invalid transferred length ${String(transferred)} for ${requested}-byte request`,
          'LOGIC_WRITE_FAILED',
          {
            reason: transferred > requested ? 'transferred-overflow' : 'transferred-invalid',
            op: 'write',
            transferred,
            requested,
          },
        );
      }
      if (transferred !== requested) {
        return transportError(`WinUsb_WritePipe partial write ${transferred}/${requested}`, 'LOGIC_WRITE_FAILED', {
          reason: 'partial-write',
          op: 'write',
          transferred,
          requested,
        });
      }
    }
    if (entry.op === 'read') {
      const data = message.data instanceof Uint8Array ? message.data : Uint8Array.from(message.data ?? []);
      if (data.length > bufferBytes) {
        return transportError(
          `WinUsb_ReadPipe reported invalid transferred length ${data.length} for ${bufferBytes}-byte request`,
          'LOGIC_READ_FAILED',
          {
            reason: 'transferred-overflow',
            op: 'read',
            transferred: data.length,
            requested: bufferBytes,
          },
        );
      }
    }
    return null;
  };

  const nativeFailureError = (entry, message) => {
    if (message?.ok !== true) {
      const error = deserializeWinUsbError(message?.error);
      if (error.op === undefined) error.op = entry.op;
      return error;
    }
    return validateNativeSuccess(entry, message);
  };

  /**
   * A native result arriving after the caller's own shorter timeout (or abort)
   * must not be dropped: the slot stayed occupied until this result, and an
   * error/disconnect/partial-write result fails the transport closed. A normal
   * late success releases the slot and resumes queue dispatch.
   */
  const faultLateNativeFailure = (entry, cause) => {
    const error = transportError(
      cause?.message ?? `WinUSB ${entry.op} native result failed after the caller request settled`,
      'LOGIC_DISCONNECTED',
      {
        reason: cause?.reason ?? `${entry.op}-late-failure`,
        op: entry.op,
        ...(cause?.code === undefined ? {} : { causeCode: cause.code }),
        ...(cause?.timeout === true ? { timeout: true } : {}),
        ...(cause?.win32Error === undefined ? {} : { win32Error: cause.win32Error }),
        ...(cause?.transferred === undefined ? {} : { transferred: cause.transferred }),
        ...(cause?.requested === undefined ? {} : { requested: cause.requested }),
        lateNativeFailure: true,
        transportBroken: true,
        transportFault: true,
      },
    );
    faultTransport(error, { target: worker, stuck: false });
  };

  const pumpQueue = () => {
    if (closed || closing || broken || worker === null || activeEntry !== null) return;
    while (queue.length > 0) {
      const entry = queue.shift();
      if (entry.settled) continue;
      if (entry.deadlineAt <= readMonotonicMs()) {
        finalizeEntry(entry, { ok: false, error: entry.timeoutError() });
        continue;
      }
      entry.sent = true;
      activeEntry = entry;
      if (entry.activeBudgetMs !== null) {
        entry.activeDeadlineAt = readMonotonicMs() + entry.activeBudgetMs;
        entry.activeTimer = setTimeout(() => {
          entry.activeTimer = null;
          if (broken || closed || closing) return;
          if (activeEntry !== entry) return;
          faultActiveTimeout(entry);
        }, entry.activeBudgetMs);
      }
      try {
        worker.postMessage({ id: entry.id, op: entry.op, ...entry.payload });
      } catch (error) {
        activeEntry = null;
        finalizeEntry(entry, { ok: false, error: error instanceof Error ? error : new Error(String(error)) });
        continue;
      }
      return;
    }
  };

  const handleWorkerFailure = (target, rawError) => {
    if (target !== worker) return;
    if (closing || closed) return;
    if (broken) return;
    const error = rawError instanceof Error ? rawError : new Error(String(rawError ?? 'WinUSB worker failed'));
    if (error.code === undefined) error.code = 'LOGIC_DISCONNECTED';
    if (error.reason === undefined) error.reason = 'worker-failure';
    error.workerFailure = true;
    error.transportBroken = true;
    error.transportFault = true;
    broken = true;
    faultError = error;
    opened = false;
    worker = null;
    workerCapabilities = null;
    // A failed/terminated worker never confirmed WinUsb_Free/CloseHandle.
    setResourceState({
      resourceReclaim: 'requires-process-restart',
      nativeHandlesReclaimPending: true,
      nativeHandlesReclaimed: false,
      releaseFailures: [],
    });
    applyResourceFields(error);
    rejectAll(error);
    trackWorkerTermination(target, Math.max(1, Math.min(DEFAULT_TERMINATE_GRACE_MS, closeBudget)));
    fail(error);
  };

  const attachWorker = (target) => {
    target.on('message', (message) => {
      // Control responses (close/reclaim) are matched by id even after a fault
      // detached `worker`; they are bounded by their own waiters and ids.
      if (message !== null && typeof message === 'object' && controlWaiters.has(message.id)) {
        controlWaiters.get(message.id)({
          ok: message.ok === true,
          reclaimed: message.reclaimed === true,
          response: message,
        });
        return;
      }
      if (target !== worker) return;
      if (message !== null && typeof message === 'object' && message.type === 'fatal') {
        if (closing) {
          finishControlWaiters({ ok: false, workerGone: true, reclaimed: false });
          return;
        }
        if (broken) return;
        handleWorkerFailure(target, deserializeWinUsbError(message.error));
        return;
      }
      if (broken || activeEntry === null || message?.id !== activeEntry.id) return;
      const entry = activeEntry;
      const failure = nativeFailureError(entry, message);
      if (entry.settled) {
        activeEntry = null;
        clearActiveTimer(entry);
        if (failure !== null) {
          // Late native failure after the caller request settled: fail closed
          // instead of releasing the slot and dispatching queued I/O.
          faultLateNativeFailure(entry, failure);
          return;
        }
        pumpQueue();
        return;
      }
      activeEntry = null;
      clearActiveTimer(entry);
      if (failure !== null) {
        finalizeEntry(entry, { ok: false, error: failure });
      } else {
        if (entry.op === 'open') {
          workerCapabilities = message.capabilities !== null && typeof message.capabilities === 'object'
            ? { ...message.capabilities }
            : null;
          setResourceState({
            resourceReclaim: 'worker-owned',
            nativeHandlesReclaimPending: false,
            nativeHandlesReclaimed: false,
            releaseFailures: [],
          });
        }
        finalizeEntry(entry, { ok: true, message });
      }
      if (entry.op === 'open' && failure !== null) {
        // Only an explicit confirmation that both WinUsb_Free and CloseHandle
        // succeeded allows the host to mark partially opened handles reclaimed.
        const release = confirmedHandleRelease(message);
        if (release.confirmed) {
          setResourceState({
            resourceReclaim: 'reclaimed',
            nativeHandlesReclaimPending: false,
            nativeHandlesReclaimed: true,
            releaseFailures: [],
          });
        } else {
          setResourceState({
            resourceReclaim: 'requires-process-restart',
            nativeHandlesReclaimPending: true,
            nativeHandlesReclaimed: false,
            releaseFailures: release.releaseFailures,
          });
        }
        applyResourceFields(failure);
      }
      pumpQueue();
    });
    target.on('error', (error) => {
      if (target !== worker) return;
      if (closing) {
        finishControlWaiters({ ok: false, workerGone: true, reclaimed: false });
        return;
      }
      if (broken) return;
      handleWorkerFailure(target, error);
    });
    target.on('exit', (code) => {
      if (target !== worker) return;
      if (closing) {
        finishControlWaiters({ ok: false, workerGone: true, reclaimed: false });
        return;
      }
      if (broken) return;
      handleWorkerFailure(target, transportError(`WinUSB worker exited unexpectedly (${String(code)})`, 'LOGIC_DISCONNECTED', {
        reason: 'worker-exit',
      }));
    });
  };

  const request = (target, op, payload, {
    timeoutMs,
    timeoutCode,
    timeoutMessage,
    signal = null,
    policyTimeoutMs = null,
    slackMs = 0,
  }) => new Promise((resolve, reject) => {
    const budget = normalizePositiveMs(timeoutMs, 1);
    const policyTimeout = policyTimeoutMs === null ? null : normalizePositiveMs(policyTimeoutMs, budget);
    const slack = Number.isFinite(Number(slackMs))
      ? Math.max(0, Math.min(0x7fffffff, Math.trunc(Number(slackMs))))
      : 0;
    const activeBudgetMs = policyTimeout === null
      ? null
      : Math.max(1, Math.min(0x7fffffff, policyTimeout + slack));
    const requestError = () => transportError(timeoutMessage ?? `WinUSB ${op} timed out after ${budget}ms`, timeoutCode ?? 'LOGIC_TIMEOUT', {
      reason: `${op}-timeout`,
      timeout: true,
      requestTimeout: true,
    });
    if (signal !== null && signal.aborted === true) {
      reject(requestError());
      return;
    }
    if (target !== worker || closed || closing) {
      reject(transportError('logic transport is not open', 'LOGIC_NOT_OPEN', { reason: 'closed' }));
      return;
    }
    if (broken) {
      reject(applyResourceFields(transportError('logic transport is broken; close and rebuild the transport', 'LOGIC_DISCONNECTED', {
        reason: faultError?.reason ?? 'transport-broken',
        ...(faultError?.op === undefined ? {} : { op: faultError.op }),
        transportBroken: true,
        transportFault: true,
        ...(faultError?.timeout === true ? { timeout: true } : {}),
        ...(faultError?.activeTimeout === true ? { activeTimeout: true } : {}),
      })));
      return;
    }
    if (queue.length >= MAX_QUEUED_REQUESTS) {
      reject(transportError(`WinUSB ${op} request queue is full`, 'LOGIC_BUSY', { reason: 'queue-full', op }));
      return;
    }
    const id = nextId++;
    const entry = {
      id,
      op,
      payload,
      resolve,
      reject,
      sent: false,
      settled: false,
      budget,
      timeoutCode,
      timeoutMessage,
      timeoutError: requestError,
      policyTimeoutMs: policyTimeout,
      slackMs: slack,
      activeBudgetMs,
      activeDeadlineAt: null,
      activeTimer: null,
      deadlineAt: readMonotonicMs() + budget,
      timer: null,
      signal,
      onAbort: null,
    };
    if (signal !== null) {
      entry.onAbort = () => {
        if (entry.settled) return;
        removeQueued(entry);
        if (entry === activeEntry) {
          finalizeEntry(entry, { ok: false, error: requestError() }, { keepActiveTimer: true });
          return;
        }
        finalizeEntry(entry, { ok: false, error: requestError() });
      };
      signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      if (entry === activeEntry && entry.sent && entry.activeDeadlineAt !== null) {
        if (entry.activeDeadlineAt - readMonotonicMs() <= ACTIVE_DEADLINE_TOLERANCE_MS) {
          faultActiveTimeout(entry);
          return;
        }
        finalizeEntry(entry, { ok: false, error: requestError() }, { keepActiveTimer: true });
        return;
      }
      removeQueued(entry);
      finalizeEntry(entry, { ok: false, error: requestError() });
    }, budget);
    queue.push(entry);
    pumpQueue();
  });

  const requireOpen = () => {
    if (closed || closing) {
      throw transportError('logic transport is not open', 'LOGIC_NOT_OPEN', { reason: 'closed' });
    }
    if (broken) {
      throw applyResourceFields(transportError('logic transport is broken; close and rebuild the transport', 'LOGIC_DISCONNECTED', {
        reason: faultError?.reason ?? 'transport-broken',
        ...(faultError?.op === undefined ? {} : { op: faultError.op }),
        ...(faultError?.timeout === true ? { timeout: true } : {}),
        ...(faultError?.activeTimeout === true ? { activeTimeout: true } : {}),
        transportBroken: true,
        transportFault: true,
      }));
    }
    if (!opened || worker === null) {
      throw transportError('logic transport is not open', 'LOGIC_NOT_OPEN', { reason: 'not-open' });
    }
    return worker;
  };

  const performOpen = async () => {
    if (platform !== 'win32' && workerFactory === null) {
      throw new Error('WinUSB transport is only available on Windows');
    }
    const created = workerFactory !== null
      ? workerFactory({ ...workerConfig })
      : new Worker(new URL('./logic-winusb-worker.js', import.meta.url), { workerData: { ...workerConfig } });
    const target = assertWorkerLike(created);
    worker = target;
    workerCapabilities = null;
    opened = false;
    broken = false;
    activeEntry = null;
    queue.length = 0;
    attachWorker(target);
    try {
      await request(target, 'open', {}, {
        timeoutMs: openTimeout,
        timeoutCode: 'LOGIC_OPEN_TIMEOUT',
        timeoutMessage: `WinUSB worker open timed out after ${openTimeout}ms`,
      });
      if (worker !== target || closed) {
        throw transportError('logic transport is not open', 'LOGIC_NOT_OPEN', { reason: closed ? 'closed' : 'disconnected' });
      }
      opened = true;
    } catch (error) {
      if (worker === target) {
        worker = null;
        opened = false;
        rejectAll(error);
        // If the open request timed out or the worker died, handle release is
        // not confirmed; only an error response carrying explicit release
        // confirmation marks the partially opened handles reclaimed.
        if (resourceState.resourceReclaim !== 'reclaimed') {
          setResourceState({
            resourceReclaim: 'requires-process-restart',
            nativeHandlesReclaimPending: true,
            nativeHandlesReclaimed: false,
          });
        }
        await trackWorkerTermination(target, Math.min(DEFAULT_TERMINATE_GRACE_MS, openTimeout));
      }
      broken = false;
      throw error;
    }
  };

  const performClose = async (options = {}) => {
    const requested = options !== null && typeof options === 'object' && Number.isFinite(Number(options.timeoutMs))
      ? Math.max(1, Math.trunc(Number(options.timeoutMs)))
      : closeBudget;
    const budget = Math.max(1, Math.min(closeBudget, requested));
    const closeDeadlineAt = readMonotonicMs() + budget;
    closing = true;
    closed = true;
    rejectAll(transportError('logic transport is closed', 'LOGIC_NOT_OPEN', { reason: 'closed' }));
    const target = worker;
    const pendingFaultTermination = faultTerminate;
    const pendingFaultTarget = faultTerminateTarget;
    faultTerminate = null;
    faultTerminateTarget = null;
    if (pendingFaultTermination !== null) {
      worker = null;
      const settled = await settleWithin(pendingFaultTermination, Math.max(1, closeDeadlineAt - readMonotonicMs()));
      if (!settled) {
        try { pendingFaultTarget?.unref?.(); } catch { /* best effort */ }
      }
    } else if (target !== null) {
      const remaining = Math.max(1, closeDeadlineAt - readMonotonicMs());
      const terminateGrace = Math.max(1, Math.min(DEFAULT_TERMINATE_GRACE_MS, Math.floor(remaining / 2)));
      const gracefulBudget = Math.max(1, remaining - terminateGrace);
      const control = await awaitControlResponse(target, 'close', gracefulBudget);
      const release = confirmedHandleRelease(control.response);
      const reclaimed = control.ok === true && release.confirmed;
      if (reclaimed) {
        setResourceState({
          resourceReclaim: 'reclaimed',
          nativeHandlesReclaimPending: false,
          nativeHandlesReclaimed: true,
          releaseFailures: [],
        });
        updateFaultResourceFields();
      } else {
        setResourceState({
          resourceReclaim: 'requires-process-restart',
          nativeHandlesReclaimPending: true,
          nativeHandlesReclaimed: false,
          releaseFailures: release.releaseFailures,
        });
        updateFaultResourceFields();
      }
      const terminateBudget = Math.max(1, Math.min(terminateGrace, closeDeadlineAt - readMonotonicMs()));
      await terminateWorker(target, terminateBudget);
      if (worker === target) worker = null;
    }
    opened = false;
    closing = false;
    workerCapabilities = null;
    for (const handler of closeHandlers) {
      try { handler('closed'); } catch { /* best effort */ }
    }
  };

  return {
    kind: 'winusb',
    path,
    maxPacketSize,
    get resourceReclaim() { return resourceState.resourceReclaim; },
    get nativeHandlesReclaimPending() { return resourceState.nativeHandlesReclaimPending; },
    get nativeHandlesReclaimed() { return resourceState.nativeHandlesReclaimed; },
    async open() {
      if (closed) throw transportError('logic WinUSB transport is closed', 'LOGIC_NOT_OPEN', { reason: 'closed' });
      if (broken) {
        throw applyResourceFields(transportError('logic WinUSB transport is broken; close and rebuild the transport', 'LOGIC_DISCONNECTED', {
          reason: 'transport-broken',
          ...(faultError?.reason === undefined ? {} : { causeReason: faultError.reason }),
          ...(faultError?.activeTimeout === true ? { activeTimeout: true, timeout: true } : {}),
          transportBroken: true,
          transportFault: true,
        }));
      }
      if (opened && worker !== null) return;
      if (openPromise !== null) return openPromise;
      openPromise = performOpen().finally(() => { openPromise = null; });
      return openPromise;
    },
    async write(frame, options = {}) {
      const target = requireOpen();
      const bytes = frame instanceof Uint8Array ? frame : Uint8Array.from(frame ?? []);
      if (bytes.length === 0) return 0;
      const optionTimeout = options !== null && typeof options === 'object' && Number.isFinite(Number(options.timeoutMs))
        ? Math.max(1, Math.trunc(Number(options.timeoutMs)))
        : null;
      const writeBudget = optionTimeout === null
        ? writeTimeout + writeSlack
        : Math.min(writeTimeout + writeSlack, optionTimeout);
      const signal = typeof AbortSignal !== 'undefined' && options?.signal instanceof AbortSignal
        ? options.signal
        : null;
      let message;
      try {
        message = await request(target, 'write', { data: new Uint8Array(bytes) }, {
          timeoutMs: writeBudget,
          timeoutCode: 'LOGIC_WRITE_TIMEOUT',
          timeoutMessage: `WinUsb_WritePipe timed out after ${writeTimeout}ms`,
          signal,
          policyTimeoutMs: writeTimeout,
          slackMs: writeSlack,
        });
      } catch (error) {
        if (!closed && error?.workerFailure !== true && error?.transportFault !== true
          && error?.transportBroken !== true && error?.requestTimeout !== true) fail(error);
        throw error;
      }
      return message.transferred;
    },
    async read({ timeoutMs = readTimeout } = {}) {
      const target = requireOpen();
      const normalizedTimeout = normalizePipeTimeoutMs(timeoutMs, readTimeout);
      let message;
      try {
        message = await request(target, 'read', { timeoutMs: normalizedTimeout }, {
          timeoutMs: normalizedTimeout + readSlack,
          timeoutCode: 'LOGIC_READ_TIMEOUT',
          timeoutMessage: `WinUsb_ReadPipe timed out after ${normalizedTimeout}ms`,
          policyTimeoutMs: normalizedTimeout,
          slackMs: readSlack,
        });
      } catch (error) {
        if (error?.code === 'LOGIC_READ_TIMEOUT' || error?.timeout === true) throw error;
        if (!closed && error?.workerFailure !== true && error?.transportFault !== true && error?.transportBroken !== true) fail(error);
        throw error;
      }
      const data = message.data instanceof Uint8Array ? message.data : Uint8Array.from(message.data ?? []);
      if (message.timeout === true) {
        Object.defineProperty(data, 'timeout', { value: true, enumerable: false, configurable: true });
      }
      return data;
    },
    resourceStatus() {
      return {
        resourceReclaim: resourceState.resourceReclaim,
        nativeHandlesReclaimPending: resourceState.nativeHandlesReclaimPending,
        nativeHandlesReclaimed: resourceState.nativeHandlesReclaimed,
        releaseFailures: [...resourceState.releaseFailures],
        workerCapabilities: workerCapabilities === null ? null : { ...workerCapabilities },
      };
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    onError(handler) {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
    close(options = {}) {
      if (closePromise !== null) return closePromise;
      closePromise = performClose(options);
      return closePromise;
    },
  };
}

export const WINUSB_LOGIC_TRANSPORT_EXPORTS = Object.freeze({
  enumerateLogicDevices,
  createWinUsbLogicTransport,
  createWinUsbApi,
  importKoffi,
  interfaceGuid: SKYLIGHT_DEVICE.interfaceGuid,
  statusOk: SKY_STATUS.OK,
});
