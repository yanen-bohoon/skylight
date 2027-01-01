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
  const data4 = [];
  for (let index = 0; index < 8; index += 1) {
    data4.push(Number.parseInt(match[5].slice(index * 2, index * 2 + 2), 16));
  }
  return {
    Data1: Number.parseInt(match[1], 16),
    Data2: Number.parseInt(match[2], 16),
    Data3: Number.parseInt(match[3], 16),
    Data4: data4,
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

/** Bind the Win32/SetupAPI/WinUSB functions used by enumeration and I/O. */
export function createWinUsbApi(koffiModule) {
  const koffi = normalizeApiModule(koffiModule);
  if (koffi === null || typeof koffi?.load !== 'function') {
    throw new Error('koffi native FFI module is not available');
  }
  const kernel32 = koffi.load('kernel32.dll');
  const setupapi = koffi.load('setupapi.dll');
  const winusb = koffi.load('winusb.dll');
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
  return {
    koffi,
    GUID,
    SP_DEVICE_INTERFACE_DATA,
    USB_INTERFACE_DESCRIPTOR,
    WINUSB_PIPE_INFORMATION,
    CreateFileW: kernel32.func('__stdcall', 'CreateFileW', 'void*', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']),
    CloseHandle: kernel32.func('__stdcall', 'CloseHandle', 'bool', ['void*']),
    GetLastError: kernel32.func('__stdcall', 'GetLastError', 'uint32', []),
    SetupDiGetClassDevsW: setupapi.func('__stdcall', 'SetupDiGetClassDevsW', 'void*', ['void*', 'str16', 'void*', 'uint32']),
    SetupDiEnumDeviceInterfaces: setupapi.func('__stdcall', 'SetupDiEnumDeviceInterfaces', 'bool', ['void*', 'void*', 'uint32', 'void*', 'void*']),
    SetupDiGetDeviceInterfaceDetailW: setupapi.func('__stdcall', 'SetupDiGetDeviceInterfaceDetailW', 'bool', ['void*', 'void*', 'void*', 'uint32', 'void*', 'void*']),
    SetupDiDestroyDeviceInfoList: setupapi.func('__stdcall', 'SetupDiDestroyDeviceInfoList', 'bool', ['void*']),
    WinUsb_Initialize: winusb.func('__stdcall', 'WinUsb_Initialize', 'bool', ['void*', koffi.out(koffi.pointer('void'))]),
    WinUsb_Free: winusb.func('__stdcall', 'WinUsb_Free', 'bool', ['void*']),
    WinUsb_QueryInterfaceSettings: winusb.func('__stdcall', 'WinUsb_QueryInterfaceSettings', 'bool', ['void*', 'uint8', 'void*']),
    WinUsb_QueryPipe: winusb.func('__stdcall', 'WinUsb_QueryPipe', 'bool', ['void*', 'uint8', 'uint8', 'void*']),
    WinUsb_GetDescriptor: winusb.func('__stdcall', 'WinUsb_GetDescriptor', 'bool', ['void*', 'uint8', 'uint8', 'uint16', 'void*', 'uint32', koffi.out(koffi.pointer('uint32'))]),
    WinUsb_SetPipePolicy: winusb.func('__stdcall', 'WinUsb_SetPipePolicy', 'bool', ['void*', 'uint8', 'uint32', 'uint32', 'void*']),
    WinUsb_WritePipe: winusb.func('__stdcall', 'WinUsb_WritePipe', 'bool', ['void*', 'uint8', 'void*', 'uint32', koffi.out(koffi.pointer('uint32')), 'void*']),
    WinUsb_ReadPipe: winusb.func('__stdcall', 'WinUsb_ReadPipe', 'bool', ['void*', 'uint8', 'void*', 'uint32', koffi.out(koffi.pointer('uint32')), 'void*']),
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
  const guidBuffer = Buffer.alloc(api.koffi.sizeof(api.GUID));
  api.koffi.encode(guidBuffer, api.GUID, guid);
  const infoSet = api.SetupDiGetClassDevsW(guidBuffer, null, null, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
  if (!infoSet) return [];
  const paths = [];
  try {
    for (let index = 0; ; index += 1) {
      const interfaceData = { cbSize: api.koffi.sizeof(api.SP_DEVICE_INTERFACE_DATA) };
      if (!api.SetupDiEnumDeviceInterfaces(infoSet, null, guidBuffer, index, interfaceData)) {
        const error = api.GetLastError();
        if (error === 259) break; // ERROR_NO_MORE_ITEMS
        break;
      }
      let required = { value: 0 };
      const detailSize = process.arch === 'x64' || process.arch === 'arm64' ? 8 : 6;
      let detail = Buffer.alloc(detailSize);
      detail.writeUInt32LE(detailSize, 0);
      let ok = api.SetupDiGetDeviceInterfaceDetailW(
        infoSet, api.koffi.as(interfaceData, api.SP_DEVICE_INTERFACE_DATA), detail, detail.length,
        api.koffi.as(required, api.koffi.pointer('uint32')), null,
      );
      if (!ok && api.GetLastError() === ERROR_INSUFFICIENT_BUFFER && required.value > 0) {
        detail = Buffer.alloc(required.value);
        detail.writeUInt32LE(detailSize, 0);
        ok = api.SetupDiGetDeviceInterfaceDetailW(
          infoSet, api.koffi.as(interfaceData, api.SP_DEVICE_INTERFACE_DATA), detail, detail.length,
          api.koffi.as(required, api.koffi.pointer('uint32')), null,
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
    if (!deviceHandle) {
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
  if (worker === null || typeof worker !== 'object') return;
  try {
    if (typeof worker.terminate === 'function') {
      await settleWithin(worker.terminate(), Math.max(1, budgetMs));
    }
  } catch { /* best effort */ }
  try { worker.unref?.(); } catch { /* best effort */ }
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
} = {}) {
  if (device === null || typeof device !== 'object' || typeof device.path !== 'string') {
    throw new TypeError('createWinUsbLogicTransport requires a normalized logic device with path');
  }
  if (api !== null || loadApi !== null) {
    throw new Error('WinUSB pipe I/O must run in a worker thread; inject workerFactory instead of a synchronous api');
  }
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
  let opened = false;
  let closed = false;
  let closing = false;
  let broken = false;
  let faultError = null;
  let faultTerminate = null;
  let openPromise = null;
  let closePromise = null;
  let closeWait = null;
  let nextId = 1;
  let activeEntry = null;
  const queue = [];
  const closeHandlers = new Set();
  const errorHandlers = new Set();

  const fail = (error) => {
    for (const handler of errorHandlers) {
      try { handler(error); } catch { /* best effort */ }
    }
  };

  const releaseCloseWait = () => {
    if (closeWait === null) return;
    const wait = closeWait;
    closeWait = null;
    wait.onGraceful();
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

  const faultActiveTimeout = (entry) => {
    if (broken || closed || closing) {
      if (!entry.settled) finalizeEntry(entry, { ok: false, error: activeTimeoutError(entry) });
      return;
    }
    const error = activeTimeoutError(entry);
    broken = true;
    opened = false;
    faultError = error;
    const target = worker;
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
    if (target !== null) {
      faultTerminate = terminateWorker(target, Math.min(DEFAULT_TERMINATE_GRACE_MS, closeBudget));
    }
    fail(error);
  };

  const pumpQueue = () => {
    if (closed || closing || broken || worker === null || activeEntry !== null) return;
    while (queue.length > 0) {
      const entry = queue.shift();
      if (entry.settled) continue;
      if (entry.deadlineAt <= Date.now()) {
        finalizeEntry(entry, { ok: false, error: entry.timeoutError() });
        continue;
      }
      entry.sent = true;
      activeEntry = entry;
      if (entry.activeBudgetMs !== null) {
        entry.activeDeadlineAt = Date.now() + entry.activeBudgetMs;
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
    rejectAll(error);
    fail(error);
    try { target.terminate?.()?.catch?.(() => {}); } catch { /* best effort */ }
  };

  const attachWorker = (target) => {
    target.on('message', (message) => {
      if (target !== worker) return;
      if (message !== null && typeof message === 'object' && message.type === 'fatal') {
        if (closing) {
          releaseCloseWait();
          return;
        }
        if (broken) return;
        handleWorkerFailure(target, deserializeWinUsbError(message.error));
        return;
      }
      if (closeWait !== null && message?.id === closeWait.id) {
        closeWait.onGraceful();
        return;
      }
      if (broken || activeEntry === null || message?.id !== activeEntry.id) return;
      const entry = activeEntry;
      activeEntry = null;
      clearActiveTimer(entry);
      if (!entry.settled) {
        if (message.ok === true) finalizeEntry(entry, { ok: true, message });
        else finalizeEntry(entry, { ok: false, error: deserializeWinUsbError(message.error) });
      }
      pumpQueue();
    });
    target.on('error', (error) => {
      if (target !== worker) return;
      if (closing) {
        releaseCloseWait();
        return;
      }
      if (broken) return;
      handleWorkerFailure(target, error);
    });
    target.on('exit', (code) => {
      if (target !== worker) return;
      if (closing) {
        releaseCloseWait();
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
      reject(transportError('logic transport is broken; close and rebuild the transport', 'LOGIC_DISCONNECTED', {
        reason: faultError?.reason ?? 'transport-broken',
        transportBroken: true,
        transportFault: true,
        ...(faultError?.timeout === true ? { timeout: true } : {}),
        ...(faultError?.activeTimeout === true ? { activeTimeout: true } : {}),
      }));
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
      deadlineAt: Date.now() + budget,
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
        if (entry.activeDeadlineAt - Date.now() <= ACTIVE_DEADLINE_TOLERANCE_MS) {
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
      throw transportError('logic transport is broken; close and rebuild the transport', 'LOGIC_DISCONNECTED', {
        reason: faultError?.reason ?? 'transport-broken',
        ...(faultError?.op === undefined ? {} : { op: faultError.op }),
        ...(faultError?.timeout === true ? { timeout: true } : {}),
        ...(faultError?.activeTimeout === true ? { activeTimeout: true } : {}),
        transportBroken: true,
        transportFault: true,
      });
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
        await terminateWorker(target, Math.min(DEFAULT_TERMINATE_GRACE_MS, openTimeout));
      }
      broken = false;
      throw error;
    }
  };

  const waitForWorkerClose = (target, budgetMs) => new Promise((resolve) => {
    const closeId = nextId++;
    let finished = false;
    let timer = null;
    const finish = (graceful) => {
      if (finished) return;
      finished = true;
      if (timer !== null) clearTimeout(timer);
      if (closeWait !== null && closeWait.id === closeId) closeWait = null;
      resolve(graceful);
    };
    closeWait = { id: closeId, onGraceful: () => finish(true) };
    timer = setTimeout(() => finish(false), Math.max(1, budgetMs));
    try {
      target.postMessage({ id: closeId, op: 'close' });
    } catch {
      finish(false);
    }
  });

  const performClose = async (options = {}) => {
    const requested = options !== null && typeof options === 'object' && Number.isFinite(Number(options.timeoutMs))
      ? Math.max(1, Math.trunc(Number(options.timeoutMs)))
      : closeBudget;
    const budget = Math.max(1, Math.min(closeBudget, requested));
    const closeDeadlineAt = Date.now() + budget;
    closing = true;
    closed = true;
    rejectAll(transportError('logic transport is closed', 'LOGIC_NOT_OPEN', { reason: 'closed' }));
    const target = worker;
    const pendingFaultTermination = faultTerminate;
    faultTerminate = null;
    if (pendingFaultTermination !== null) {
      worker = null;
      await settleWithin(pendingFaultTermination, Math.max(1, closeDeadlineAt - Date.now()));
    } else if (target !== null) {
      const remaining = Math.max(1, closeDeadlineAt - Date.now());
      const terminateGrace = Math.max(1, Math.min(DEFAULT_TERMINATE_GRACE_MS, Math.floor(remaining / 2)));
      const gracefulBudget = Math.max(1, remaining - terminateGrace);
      const graceful = await waitForWorkerClose(target, gracefulBudget);
      if (!graceful) {
        await terminateWorker(target, Math.max(1, Math.min(terminateGrace, closeDeadlineAt - Date.now())));
      }
      if (worker === target) worker = null;
    }
    opened = false;
    closing = false;
    for (const handler of closeHandlers) {
      try { handler('closed'); } catch { /* best effort */ }
    }
  };

  return {
    kind: 'winusb',
    path,
    maxPacketSize,
    async open() {
      if (closed) throw transportError('logic WinUSB transport is closed', 'LOGIC_NOT_OPEN', { reason: 'closed' });
      if (broken) {
        throw transportError('logic WinUSB transport is broken; close and rebuild the transport', 'LOGIC_DISCONNECTED', {
          reason: 'transport-broken',
          ...(faultError?.reason === undefined ? {} : { causeReason: faultError.reason }),
          ...(faultError?.activeTimeout === true ? { activeTimeout: true, timeout: true } : {}),
          transportBroken: true,
          transportFault: true,
        });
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
      const transferred = message.transferred;
      if (!Number.isSafeInteger(transferred) || transferred < 0 || transferred > bytes.length) {
        const error = transportError(`WinUsb_WritePipe reported invalid transferred length ${String(transferred)} for ${bytes.length}-byte request`, 'LOGIC_WRITE_FAILED', {
          reason: transferred > bytes.length ? 'transferred-overflow' : 'transferred-invalid',
          transferred,
          requested: bytes.length,
        });
        fail(error);
        throw error;
      }
      if (transferred !== bytes.length) {
        const error = transportError(`WinUsb_WritePipe partial write ${transferred}/${bytes.length}`, 'LOGIC_WRITE_FAILED', {
          reason: 'partial-write',
          transferred,
          requested: bytes.length,
        });
        fail(error);
        throw error;
      }
      return transferred;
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
      if (data.length > bufferBytes) {
        const error = transportError(`WinUsb_ReadPipe reported invalid transferred length ${data.length} for ${bufferBytes}-byte request`, 'LOGIC_READ_FAILED', {
          reason: 'transferred-overflow',
          transferred: data.length,
          requested: bufferBytes,
        });
        fail(error);
        throw error;
      }
      if (message.timeout === true) {
        Object.defineProperty(data, 'timeout', { value: true, enumerable: false, configurable: true });
      }
      return data;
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
